import os
from langchain_google_genai import ChatGoogleGenerativeAI
from dotenv import load_dotenv
from llm_text import LLM_ATTEMPTS, UNTRUSTED_NOTICE, complete_text, untrusted_block

load_dotenv()

SUPPORTED_TARGETS = ("Hindi", "English")

class Translator:
    def __init__(self):
        self._llm = None  # created on first use so the server can start without a key
        self.price = 0.05  # Standard marketplace price

    @property
    def llm(self):
        if self._llm is None:
            self._llm = ChatGoogleGenerativeAI(
                model=os.getenv("GEMINI_MODEL", "gemini-2.5-flash"),
                temperature=0,
                max_retries=LLM_ATTEMPTS,
            )
        return self._llm

    def execute(self, text, target_language=None):
        """
        Translate between English and Hindi.
        - target_language "Hindi" or "English": translate into that language (planned workflows)
        - None: auto-detect (Hindi/Indian language -> English, English -> Hindi)
        """
        if target_language is not None and target_language not in SUPPORTED_TARGETS:
            raise ValueError(f"Unsupported target language: {target_language}")
        if target_language:
            instruction = (
                f"Translate the following text into {target_language}. "
                f"If it is already in {target_language}, return it unchanged. "
            )
        else:
            instruction = (
                "Detect the language of the following text. "
                "If it's in Hindi or any Indian language, translate it to English. "
                "If it's in English, translate it to Hindi. "
            )
        prompt = (
            instruction
            + "Return only the complete translated text with proper punctuation. "
            + "Make sure all sentences are complete.\n"
            + "Translate the whole text from start to end: do not shorten, summarize or skip any part, "
            + "and do not add notes or comments of your own.\n"
            + UNTRUSTED_NOTICE + "\n\n"
            + untrusted_block(str(text))
        )

        response = self.llm.invoke(prompt)

        # Returns structured data for the Orchestrator to handle chaining and payments
        return {
            "output": complete_text(response),
            "cost": self.price
        }
