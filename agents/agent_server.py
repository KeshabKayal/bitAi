"""
Agent API Server - Exposes Python agents via HTTP for the Node.js backend.
Run with: python agent_server.py
"""

import os
from flask import Flask, request, jsonify
from dotenv import load_dotenv

# Load environment variables
load_dotenv()

app = Flask(__name__)
# Only the Node backend calls this server (server-to-server), so no CORS.
# Cap request bodies (base64 PDFs are the largest input).
app.config['MAX_CONTENT_LENGTH'] = 15 * 1024 * 1024

# Import agents
from summarizer import SummarizerAgent
from translator import Translator
from scraper import ScraperAgent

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


class LLMUnavailable(Exception):
    """Gemini failed (bad/missing key, quota exhausted, model error)."""


def run_llm_agent(agent, text):
    try:
        return agent.execute(text)
    except Exception as e:
        # Log the detail server-side only; it can include request metadata.
        print(f"[AgentServer] Gemini call failed: {e.__class__.__name__}: {str(e)[:300]}")
        raise LLMUnavailable()


@app.route('/health', methods=['GET'])
def health():
    return jsonify({"status": "ok", "agents": ["summarizer", "translator", "pdf_loader", "scraper"]})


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
        
        print(f"[AgentServer] Executing {service_type} with input: {str(input_data)[:100]}...")
        
        result = None
        
        if service_type == 'summarizer':
            # Extract text from input - handle string (chained workflow) or dict
            if isinstance(input_data, str):
                text = input_data
            else:
                text = input_data.get('text') or input_data.get('prompt') or input_data.get('output') or str(input_data)
            result = run_llm_agent(summarizer, text)
            
        elif service_type == 'translation':
            # Extract text from input - handle string (chained workflow) or dict
            if isinstance(input_data, str):
                text = input_data
            else:
                text = input_data.get('text') or input_data.get('output') or str(input_data)
            result = run_llm_agent(translator, text)
            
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
        
        print(f"[AgentServer] {service_type} completed. Output: {str(result.get('output', ''))[:100]}...")
        
        return jsonify({
            "success": True,
            "output": result.get('output'),
            "cost": result.get('cost', 0)
        })
        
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
