FROM node:20-alpine

WORKDIR /app

# Python runtime for the mutual fund statement extractor (python/mf_extract.py:
# casparser for CAMS / KFintech / NSDL / CDSL CAS, pdfplumber for any other
# PDF). Installed in its own venv, before the app is copied, so the layer is
# cached across code-only builds. Every dependency ships a musl wheel, so no
# compiler is needed. Without this layer the API still imports PDFs, through
# pdf.js, but cannot parse a CAS.
COPY python/requirements.txt /opt/mf-requirements.txt
RUN apk add --no-cache python3 \
 && python3 -m venv /opt/mf \
 && /opt/mf/bin/pip install --no-cache-dir -r /opt/mf-requirements.txt
ENV MF_PYTHON=/opt/mf/bin/python

COPY package*.json ./

RUN npm ci --only=production

COPY . .

RUN npm run build

EXPOSE 3001

CMD ["node", "dist/main"]
