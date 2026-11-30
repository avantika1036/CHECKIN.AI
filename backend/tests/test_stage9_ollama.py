import json

import httpx
import pytest

from app.llm.base import LLMError, LLMUnavailable
from app.llm.ollama import OllamaProvider
from app.understanding import Understanding

OK_JSON = {"intent": "register_visitor", "name": {"value": "Maya Chen", "evidence": "Maya Chen"}}


def test_ollama_uses_its_local_chat_api_and_json_schema():
    seen = []

    def respond(request):
        seen.append(request)
        return httpx.Response(200, json={
            "message": {"content": json.dumps(OK_JSON)},
            "prompt_eval_count": 20,
            "eval_count": 15,
        })

    provider = OllamaProvider(base_url="http://ollama.test:11434", model="qwen2.5:3b",
                              transport=httpx.MockTransport(respond))
    try:
        assert json.loads(provider.generate_json("system rules", "visitor sentence", Understanding)) == OK_JSON
        request = seen[0]
        assert str(request.url) == "http://ollama.test:11434/api/chat"
        body = json.loads(request.content)
        assert body["model"] == "qwen2.5:3b" and body["stream"] is False
        assert body["options"]["temperature"] == 0
        assert body["format"]["properties"]["intent"]
        assert [message["role"] for message in body["messages"]] == ["system", "user"]
        assert "authorization" not in request.headers
        assert provider.calls == 1 and provider.total_tokens == 35
    finally:
        provider.close()


def test_missing_local_model_is_reported_without_remote_fallback():
    provider = OllamaProvider(
        base_url="http://ollama.test:11434",
        model="missing-model",
        transport=httpx.MockTransport(lambda request: httpx.Response(
            404, json={"error": "model 'missing-model' not found"})),
    )
    try:
        with pytest.raises(LLMError, match="ollama pull missing-model"):
            provider.generate_json("s", "u", Understanding)
    finally:
        provider.close()


def test_unreachable_ollama_is_reported_as_local_unavailable():
    def offline(request):
        raise httpx.ConnectError("connection refused", request=request)

    provider = OllamaProvider(base_url="http://ollama.test:11434", model="qwen2.5:3b",
                              transport=httpx.MockTransport(offline))
    try:
        with pytest.raises(LLMUnavailable, match="local Ollama"):
            provider.generate_json("s", "u", Understanding)
    finally:
        provider.close()
