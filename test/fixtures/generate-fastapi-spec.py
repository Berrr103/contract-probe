"""Generate the OpenAPI fixture from the FastAPI app.

Run: python test/fixtures/generate-fastapi-spec.py > test/fixtures/fastapi-openapi.json
The output is framework-generated, not hand-written: every model is a $ref into
components.schemas, validation errors reuse HTTPValidationError, and non-JSON endpoints
appear as multipart/form-data or application/x-www-form-urlencoded.
"""

import json
import sys

from fastapi_app import app

sys.stdout.reconfigure(encoding="utf-8")
print(json.dumps(app.openapi(), indent=2, ensure_ascii=False))
