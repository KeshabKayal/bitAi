# Production server for the Python agents. Bound to localhost: only the Node
# backend in the same container talks to it.
import os

bind = f"127.0.0.1:{os.getenv('AGENT_SERVER_PORT', '5001')}"
workers = int(os.getenv('AGENT_WORKERS', '2'))
threads = 4
timeout = 120          # Gemini calls and PDF parsing can be slow
graceful_timeout = 30
accesslog = "-"
errorlog = "-"
