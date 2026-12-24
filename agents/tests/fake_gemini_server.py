"""
TEST ONLY. The agent server with Gemini replaced by a stub, for end-to-end tests without an API key.

The stub answers the way langchain-google-genai 4.x does for Gemini replies that carry a thought
signature: AIMessage.content is a list of content blocks, not a string. So it also exercises the
output normalisation (llm_text.message_text) and multi-step chaining.

Run from agents/:  python tests/fake_gemini_server.py      (serves on 127.0.0.1:5001)
Never deploy this.
"""
import json
import os
import re
import sys
import time

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))

from langchain_core.messages import AIMessage  # noqa: E402

import agent_server  # noqa: E402


class FakeLLM:
    def __init__(self, label):
        self.label = label

    def invoke(self, prompt):
        time.sleep(float(os.getenv("FAKE_LLM_DELAY", "0")))  # seconds, to test slow runs
        text = prompt.rsplit("<untrusted_text>", 1)[-1].split("</untrusted_text>", 1)[0].strip()
        last_line = (text.splitlines() or [""])[-1][:120]
        return AIMessage(content=[{"type": "text", "text": f"[{self.label}] {last_line}", "extras": {"signature": "c2ln"}}])


class FakePlannerLLM:
    """
    Rule-based stand-in for the planner model. It reads the goal from the prompt and answers with
    the JSON a well-behaved model would give. A goal starting with "STUB_RAW:" returns the rest
    verbatim, so tests can feed the backend malformed or malicious model output.
    """

    UNSUPPORTED = ("french", "spanish", "german", "japanese", "chinese", "image", "picture", "email", "video")

    def invoke(self, prompt):
        goal = prompt.rsplit("<goal>", 1)[-1].split("</goal>", 1)[0].strip()
        if goal.startswith("STUB_RAW:"):
            return AIMessage(content=goal[len("STUB_RAW:"):])
        return AIMessage(content=[{"type": "text", "text": json.dumps(self.plan(goal))}])

    def plan(self, goal):
        lower = goal.lower()
        for word in self.UNSUPPORTED:
            if word in lower:
                return {"feasible": False, "reason": f"No available agent can handle '{word}'.", "steps": []}
        steps = []
        url = re.search(r"https?://[^\s<>\"']+", goal)
        if url:
            steps.append({"id": "s1", "service": "scraper", "input": {"from": "user", "value": url.group(0).rstrip(".,)")}})
        source = "s1" if steps else None
        user_text = goal.split(":", 1)[1].strip() if ":" in goal else goal

        def add(service, **extra):
            nonlocal source
            sid = f"s{len(steps) + 1}"
            step_input = {"from": source} if source else {"from": "user", "value": user_text}
            steps.append({"id": sid, "service": service, "input": step_input, **extra})
            source = sid

        if "summar" in lower:
            add("summarizer")
        if "translat" in lower or "hindi" in lower:
            add("translation", targetLanguage="Hindi" if "hindi" in lower else "English")
        if not steps:
            return {"feasible": False, "reason": "The goal does not ask for anything the agents can do.", "steps": []}
        return {"feasible": True, "steps": steps}


agent_server.summarizer._llm = FakeLLM("stub summary")
agent_server.translator._llm = FakeLLM("stub translation")
agent_server.planner._llm = FakePlannerLLM()

if __name__ == "__main__":
    agent_server.app.run(host="127.0.0.1", port=int(os.getenv("AGENT_SERVER_PORT", "5001")))
