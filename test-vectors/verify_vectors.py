"""Independent check of the evidence manifest test vectors (Python standard library only).

Usage: python test-vectors/verify_vectors.py [vector-file.json]
Without an argument it checks both versions.
It re-implements canonicalization from the written spec, not from the app's code.
"""
import hashlib
import json
import sys
from pathlib import Path

FILE_KEYS = ["fileHash", "fileName", "fileSize", "mediaType"]
BINDING_KEYS = ["processInstanceId", "schemaVersion", "stepNumber", "submittedBy", "taskId"]


def canonicalize(manifest):
    ordered = {"createdAt": manifest["createdAt"]}
    if manifest["schemaVersion"] == 1:
        ordered.update({key: manifest[key] for key in FILE_KEYS})
    else:
        ordered["files"] = [{key: item[key] for key in FILE_KEYS} for item in manifest["files"]]
    ordered.update({key: manifest[key] for key in BINDING_KEYS})
    return json.dumps(ordered, ensure_ascii=False, separators=(",", ":"))


def check(path):
    print(path.name)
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
    return failures


def main():
    here = Path(__file__)
    paths = [Path(sys.argv[1])] if len(sys.argv) > 1 else [here.with_name(f"evidence-manifest-v{n}.json") for n in (1, 2)]
    return 1 if sum(check(path) for path in paths) else 0


if __name__ == "__main__":
    sys.exit(main())
