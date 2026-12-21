"""Run from agents/: python -m unittest discover -s tests"""
import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from llm_text import input_text, message_text  # noqa: E402


class MessageTextTest(unittest.TestCase):
    def test_string_content(self):
        self.assertEqual(message_text("A summary."), "A summary.")

    def test_content_blocks_with_signature(self):
        # langchain-google-genai 4.x, Gemini reply carrying a thought signature
        blocks = [{"type": "text", "text": "A summary.", "extras": {"signature": "c2ln"}}]
        self.assertEqual(message_text(blocks), "A summary.")

    def test_multiple_parts(self):
        self.assertEqual(message_text(["A ", "summary."]), "A summary.")
        self.assertEqual(message_text([{"type": "text", "text": "A "}, {"type": "text", "text": "summary."}]), "A summary.")

    def test_non_text_blocks_are_dropped(self):
        blocks = [{"type": "thinking", "thinking": "hidden"}, {"type": "text", "text": "Answer."}]
        self.assertEqual(message_text(blocks), "Answer.")

    def test_none(self):
        self.assertEqual(message_text(None), "")


class InputTextTest(unittest.TestCase):
    def test_request_input(self):
        self.assertEqual(input_text({"text": "hello", "url": "hello", "prompt": "hello"}), "hello")

    def test_previous_llm_step_string(self):
        self.assertEqual(input_text("Summary of the page."), "Summary of the page.")

    def test_previous_scraper_step(self):
        scraped = {"status": "success", "url": "https://example.com", "title": "Example Domain", "content": "Body text."}
        self.assertEqual(input_text(scraped), "Example Domain\n\nBody text.")

    def test_previous_step_content_blocks(self):
        self.assertEqual(input_text([{"type": "text", "text": "Summary.", "extras": {"signature": "x"}}]), "Summary.")

    def test_wrapped_content_blocks(self):
        self.assertEqual(input_text({"output": [{"type": "text", "text": "Summary."}]}), "Summary.")

    def test_nothing_to_process(self):
        self.assertEqual(input_text(None), "")
        self.assertEqual(input_text({"status": "error", "content": None}), "")
        self.assertEqual(input_text([]), "")


if __name__ == "__main__":
    unittest.main()
