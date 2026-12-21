import os
from langchain_google_genai import ChatGoogleGenerativeAI
from dotenv import load_dotenv
from llm_text import message_text

load_dotenv()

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
            )
        return self._llm

    def execute(self, text):
        """
        Auto-detect language and translate:
        - Hindi input -> English output
        - English input -> Hindi output
        """
        # Let Gemini detect language and translate accordingly
        prompt = (
            f"Detect the language of the following text. "
            f"If it's in Hindi or any Indian language, translate it to English. "
            f"If it's in English, translate it to Hindi. "
            f"Return only the complete translated text with proper punctuation. "
            f"Make sure all sentences are complete.\n\n"
            f"Text: {text}"
        )
        
        response = self.llm.invoke(prompt)
        
        # Returns structured data for the Orchestrator to handle chaining and payments
        return {
            "output": message_text(response.content),
            "cost": self.price
        }