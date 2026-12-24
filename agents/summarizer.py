import os

from llm_text import LLM_ATTEMPTS, UNTRUSTED_NOTICE, complete_text, untrusted_block
from langchain_google_genai import ChatGoogleGenerativeAI
class SummarizerAgent:
    def __init__(self):
        self._llm = None  # created on first use so the server can start without a key

    @property
    def llm(self):
        if self._llm is None:
            self._llm = ChatGoogleGenerativeAI(
                model=os.getenv("GEMINI_MODEL", "gemini-2.5-flash"),
                temperature=0,
                max_retries=LLM_ATTEMPTS,
            )
        return self._llm

    def execute(self, text_input):
        # Taking context from the Orchestrator's current data
        prompt = f"""Summarize the following text in 3-4 complete sentences. 
Keep key technical terms and important details.
Output plain text only - no markdown formatting like **bold** or *italic*.
IMPORTANT: Make sure every sentence is complete and ends with proper punctuation.
{UNTRUSTED_NOTICE}

{untrusted_block(str(text_input))}"""
        response = self.llm.invoke(prompt)
        
        return {
            "output": complete_text(response),
            "cost": 0.03 # Fixed cost for demo
        }