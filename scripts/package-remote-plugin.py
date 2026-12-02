"""Bundle the FarmaFaro skills and an HTTPS MCP for a desktop client."""
import argparse
import json
import tempfile
from pathlib import Path
from urllib.parse import urlsplit
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("--url", help="HTTPS MCP endpoint")
parser.add_argument("--output", type=Path, required=True, help="New ZIP file or marketplace directory")
parser.add_argument("--format", choices=("claude-zip", "claude-directory", "codex-marketplace"), default="claude-zip")
args = parser.parse_args()
if args.format == "claude-directory":
    directory_url = "https://mcp.farmafaro.com/mcp/directory"
    if args.url and args.url != directory_url:
        parser.error("The directory package requires the directory endpoint")
    args.url = directory_url
elif not args.url:
    parser.error("--url is required")
url = urlsplit(args.url)
if url.scheme != "https" or not url.hostname or url.username is not None or url.password is not None or url.query or url.fragment:
    parser.error("Provide an HTTPS URL without embedded credentials, query or fragment")
base = Path(__file__).resolve().parents[1] / "plugins" / "farmafaro"
manifest = ".codex-plugin/plugin.json" if args.format == "codex-marketplace" else ".claude-plugin/plugin.json"
files = {manifest: (base / manifest).read_bytes()}
if args.format == "claude-directory":
    metadata = json.loads(files[manifest])
    metadata["description"] = "Consulte catálogo, estoque e retirada na Drogasil, Pague Menos, Drogaria São Paulo, Droga Raia e Farmácias São João."
    files[manifest] = (json.dumps(metadata, ensure_ascii=False, indent=2) + "\n").encode()
    files["skills/consultar-farmacias/SKILL.md"] = (base.parents[1] / "deploy/claude-directory/SKILL.md").read_bytes()
else:
    for path in sorted((base / "skills").glob("*/SKILL.md")):
        files[path.relative_to(base).as_posix()] = path.read_bytes()
server_name = "farmafaro-cloud" if args.format == "codex-marketplace" else "farmacias-br"
servers = {"mcpServers": {server_name: {"type": "http", "url": args.url}}}
files[".mcp.json"] = (json.dumps(servers, indent=2) + "\n").encode()
if args.format == "codex-marketplace":
    if args.output.exists():
        parser.error("The marketplace output directory already exists")
    marketplace = json.loads((base.parents[1] / ".agents/plugins/marketplace.json").read_text())
    marketplace["name"] = "farmafaro-hosted"
    marketplace["interface"]["displayName"] = "FarmaFaro Cloud"
    with tempfile.TemporaryDirectory(dir=args.output.parent) as staging:
        root = Path(staging) / "marketplace"
        index = root / ".agents/plugins/marketplace.json"
        index.parent.mkdir(parents=True)
        index.write_text(json.dumps(marketplace, indent=2, ensure_ascii=False) + "\n")
        for name, content in files.items():
            target = root / "plugins/farmafaro" / name
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(content)
        root.rename(args.output)
    raise SystemExit(0)

with ZipFile(args.output, "x") as archive:
    for name, content in sorted(files.items()):
        entry = ZipInfo(name)
        entry.external_attr = 0o100644 << 16
        archive.writestr(entry, content, compress_type=ZIP_DEFLATED)
