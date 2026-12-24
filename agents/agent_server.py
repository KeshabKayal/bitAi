"""
Agent API Server - Exposes Python agents via HTTP for the Node.js backend.
Run with: python agent_server.py
"""

import os
import sys
from flask import Flask, request, jsonify
from dotenv import load_dotenv

# Logging must never fail a request: a Hindi character on a non-UTF-8 stdout (Windows, some
# containers) would otherwise raise after the work is done.
for _stream in (sys.stdout, sys.stderr):
    if hasattr(_stream, "reconfigure"):
        _stream.reconfigure(errors="backslashreplace")

# Load environment variables
load_dotenv()

app = Flask(__name__)
# Only the Node backend calls this server (server-to-server), so no CORS.
# Cap request bodies (base64 PDFs are the largest input).
app.config['MAX_CONTENT_LENGTH'] = 15 * 1024 * 1024

# Import agents
from llm_text import IncompleteOutput, input_text
from summarizer import SummarizerAgent
from translator import SUPPORTED_TARGETS, Translator
from scraper import ScraperAgent
from planner import PlannerAgent, validate_request as validate_plan_request

# Try to import PDF loader (may fail if dependencies missing)
try:
    from pdf_loader import PDFLoaderAgent
    pdf_loader = PDFLoaderAgent()
except Exception as e:
    print(f"[Warning] PDF Loader not available: {e}")
    pdf_loader = None

# Initialize agents
summarizer = SummarizerAgent()
translator = Translator()
scraper = ScraperAgent()
planner = PlannerAgent()


class LLMUnavailable(Exception):
    """Gemini failed (bad/missing key, quota exhausted, model error)."""


def run_llm_agent(fn, *args):
    try:
        return fn(*args)
    except IncompleteOutput:
        raise
    except Exception as e:
        # Log the detail server-side only; it can include request metadata.
        print(f"[AgentServer] Gemini call failed: {e.__class__.__name__}: {str(e)[:300]}")
        raise LLMUnavailable()


@app.route('/health', methods=['GET'])
def health():
    return jsonify({"status": "ok", "agents": ["summarizer", "translator", "pdf_loader", "scraper", "planner"]})


@app.route('/plan', methods=['POST'])
def plan():
    """
    Ask Gemini for a plan. Returns the model's raw reply text; the backend validates it.
    Request body: {"goal": str, "services": [{"type", "description", "accepts", "produces", "params"?}]}
    """
    try:
        goal, services = validate_plan_request(request.get_json(silent=True) or {})
    except ValueError as e:
        return jsonify({"success": False, "error": str(e)}), 400
    try:
        text = planner.execute(goal, services)
    except Exception as e:
        print(f"[AgentServer] Planner call failed: {e.__class__.__name__}: {str(e)[:300]}")
        return jsonify({
            "success": False,
            "error_type": "llm_unavailable",
            "error": "The AI model is unavailable (Gemini error or quota exhausted)"
        }), 503
    return jsonify({"success": True, "text": text})


@app.route('/execute', methods=['POST'])
def execute():
    """
    Execute an agent service.
    
    Request body:
    {
        "service_type": "summarizer" | "translation" | "pdf_loader" | "scraper",
        "input": { ... }  // Service-specific input
    }
    """
    try:
        data = request.get_json(silent=True) or {}
        service_type = data.get('service_type')
        input_data = data.get('input', {})
        
        print(f"[AgentServer] Executing {service_type}, {len(str(input_data))} characters in")
        
        result = None
        
        if service_type in ('summarizer', 'translation'):
            # Request input ({"text": ...}) or the previous step's output in a workflow:
            # a string, the scraper's {"title", "content", ...} or a list of content blocks
            # Planned workflows send {"data": <text or previous output>, "target_language": ...}
            target_language = None
            if isinstance(input_data, dict) and 'target_language' in input_data:
                target_language = input_data.get('target_language')
                if service_type != 'translation' or target_language not in SUPPORTED_TARGETS:
                    return jsonify({"success": False, "error": "Unsupported target language"}), 400
                input_data = input_data.get('data')
            text = input_text(input_data)
            if not text.strip():
                return jsonify({
                    "success": False,
                    "error": "No text to process (empty input, or the previous step returned no text)"
                }), 400
            if service_type == 'summarizer':
                result = run_llm_agent(summarizer.execute, text)
            else:
                result = run_llm_agent(translator.execute, text, target_language)
            
        elif service_type == 'pdf_loader':
            if pdf_loader:
                # Handle string input (chained workflow) - wrap in dict
                if isinstance(input_data, str):
                    # String could be a file path or content from previous step
                    input_data = {'text': input_data}
                result = pdf_loader.execute(input_data)
            else:
                result = {"output": "PDF Loader not available", "cost": 0.01}
                
        elif service_type == 'scraper':
            # Handle string input (chained workflow) - treat as URL
            if isinstance(input_data, str):
                input_data = {'url': input_data}
            result = scraper.execute(input_data)
            
        else:
            return jsonify({
                "success": False,
                "error": f"Unknown service type: {service_type}"
            }), 400
        
        print(f"[AgentServer] {service_type} completed, {len(str(result.get('output', '')))} characters out")
        
        return jsonify({
            "success": True,
            "output": result.get('output'),
            "cost": result.get('cost', 0)
        })
        
    except IncompleteOutput as e:
        # Not a 5xx: trying again would end the same way
        return jsonify({"success": False, "error": str(e)}), 422

    except LLMUnavailable:
        return jsonify({
            "success": False,
            "error_type": "llm_unavailable",
            "error": "The AI model is unavailable (Gemini error or quota exhausted)"
        }), 503

    except Exception as e:
        print(f"[AgentServer] Error: {e}")
        return jsonify({
            "success": False,
            "error": str(e)
        }), 500


if __name__ == '__main__':
    port = int(os.getenv('AGENT_SERVER_PORT', 5001))
    # Local development only. In production run: gunicorn -c gunicorn.conf.py agent_server:app
    host = os.getenv('AGENT_SERVER_HOST', '127.0.0.1')
    print(f"[AgentServer] Starting dev server on {host}:{port}...")
    app.run(host=host, port=port, debug=os.getenv('FLASK_DEBUG') == '1')
