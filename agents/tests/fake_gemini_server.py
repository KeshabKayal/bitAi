"""
TEST ONLY. The agent server with Gemini replaced by a stub, for end-to-end tests without an API key.

The stub answers the way langchain-google-genai 4.x does for Gemini replies that carry a thought
signature: AIMessage.content is a list of content blocks, not a string. So it also exercises the
output normalisation (llm_text.message_text) and multi-step chaining.

Run from agents/:  python tests/fake_gemini_server.py      (serves on 127.0.0.1:5001)
Never deploy this.
"""
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))

from langchain_core.messages import AIMessage  # noqa: E402

import agent_server  # noqa: E402


class FakeLLM:
    def __init__(self, label):
        self.label = label

    def invoke(self, prompt):
        last_line = prompt.strip().splitlines()[-1][:120]
        return AIMessage(content=[{"type": "text", "text": f"[{self.label}] {last_line}", "extras": {"signature": "c2ln"}}])


agent_server.summarizer._llm = FakeLLM("stub summary")
agent_server.translator._llm = FakeLLM("stub translation")

if __name__ == "__main__":
    agent_server.app.run(host="127.0.0.1", port=int(os.getenv("AGENT_SERVER_PORT", "5001")))
