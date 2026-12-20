"""Independent check of the evidence manifest v1 test vectors (Python standard library only).

Usage: python test-vectors/verify_vectors.py [test-vectors/evidence-manifest-v1.json]
It re-implements canonicalization from the written spec, not from the app's code.
"""
import hashlib
import json
import sys
from pathlib import Path

KEYS = ["createdAt", "fileHash", "fileName", "fileSize", "mediaType", "processInstanceId",
        "schemaVersion", "stepNumber", "submittedBy", "taskId"]


def canonicalize(manifest):
    ordered = {key: manifest[key] for key in KEYS}
    return json.dumps(ordered, ensure_ascii=False, separators=(",", ":"))


def main():
    path = Path(sys.argv[1]) if len(sys.argv) > 1 else Path(__file__).with_name("evidence-manifest-v1.json")
    data = json.loads(path.read_text(encoding="utf-8"))
    failures = 0
    for vector in data["vectors"]:
        canonical = canonicalize(vector["manifest"])
        encoded = canonical.encode("utf-8")
        digest = hashlib.sha256(encoded).hexdigest()
        ok = canonical == vector["canonical"] and len(encoded) == vector["canonicalUtf8Length"] and digest == vector["manifestHash"]
        failures += not ok
        print(f"{'OK  ' if ok else 'FAIL'} {vector['name']}: {digest}")
    for item in data["equivalents"]:
        target = next(v for v in data["vectors"] if v["name"] == item["canonicalizesTo"])
        ok = canonicalize(item["input"]) == target["canonical"]
        failures += not ok
        print(f"{'OK  ' if ok else 'FAIL'} {item['name']} -> {item['canonicalizesTo']}")
    print(f"{len(data['vectors']) + len(data['equivalents']) - failures} passed, {failures} failed")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
