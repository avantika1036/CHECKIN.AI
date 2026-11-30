"""Local Ollama chat API provider; it never routes requests to a remote model."""
import httpx
from pydantic import BaseModel

from .base import LLMError, LLMUnavailable


class OllamaProvider:
    def __init__(self, *, base_url: str, model: str, timeout_seconds: float = 120,
                 transport: httpx.BaseTransport | None = None):
        self.name = f"ollama:{model}"
        self._model = model
        self._client = httpx.Client(
            base_url=base_url.rstrip("/"),
            timeout=httpx.Timeout(timeout_seconds, connect=min(5.0, timeout_seconds)),
            transport=transport,
        )
        self.calls = 0
        self.total_tokens = 0

    def generate_json(self, system: str, user: str, schema: type[BaseModel]) -> str:
        body = {
            "model": self._model,
            "messages": [{"role": "system", "content": system}, {"role": "user", "content": user}],
            "stream": False,
            "format": schema.model_json_schema(),
            "options": {"temperature": 0},
        }
        try:
            response = self._client.post("/api/chat", json=body)
        except httpx.TimeoutException as exc:
            raise LLMUnavailable(f"Ollama timed out ({type(exc).__name__})") from exc
        except httpx.HTTPError as exc:
            raise LLMUnavailable("Could not reach the local Ollama server") from exc

        if response.status_code != 200:
            self._raise_for(response)
        try:
            data = response.json()
            content = data["message"]["content"]
        except (ValueError, KeyError, TypeError) as exc:
            raise LLMUnavailable("Ollama returned an unexpected response") from exc
        if not isinstance(content, str) or not content.strip():
            raise LLMUnavailable("Ollama returned an empty answer")
        self.calls += 1
        self.total_tokens += int(data.get("prompt_eval_count") or 0) + int(data.get("eval_count") or 0)
        return content

    def _raise_for(self, response: httpx.Response) -> None:
        try:
            data = response.json()
            detail = str(data.get("error") or "")[:160]
        except ValueError:
            detail = response.text[:160]
        if response.status_code in (408, 429) or response.status_code >= 500:
            raise LLMUnavailable(f"Ollama temporary error {response.status_code}: {detail}")
        if response.status_code == 404:
            if "model" in detail.lower() and "not found" in detail.lower():
                raise LLMError(f"Ollama model '{self._model}' is not installed; run `ollama pull {self._model}`")
            raise LLMError("Ollama API endpoint was not found; check OLLAMA_BASE_URL")
        raise LLMError(f"Ollama rejected the request ({response.status_code}): {detail}")

    def close(self) -> None:
        self._client.close()
