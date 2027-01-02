"""One reviewed resource policy for packaging, delivery and host activation."""
import json
from pathlib import Path
import sys


def load_capacity(path):
    def unique(pairs):
        result = {}
        for key, value in pairs:
            if key in result:
                raise ValueError("duplicate capacity field")
            result[key] = value
        return result

    value = json.loads(Path(path).read_text(), object_pairs_hook=unique)
    keys = {"compressed_bytes", "tar_bytes", "runtime_bytes", "entries",
            "metadata_bytes", "transfer_seconds"}
    if (not isinstance(value, dict) or value.keys() != keys or
            any(type(n) is not int or not 0 < n <= 9007199254740991 for n in value.values()) or
            value["compressed_bytes"] > value["tar_bytes"] or
            value["runtime_bytes"] + value["entries"] * 1024 + 10240 > value["tar_bytes"]):
        raise ValueError("invalid capacity policy")
    return value


CAPACITY = load_capacity(Path(__file__).with_name("capacity.json"))


def report_usage(compressed_bytes, tar_bytes, runtime_bytes, entries):
    used = dict(compressed_bytes=compressed_bytes, tar_bytes=tar_bytes,
                runtime_bytes=runtime_bytes, entries=entries)
    print(json.dumps(dict(event="runtime-capacity", used=used,
                          warning=any(n * 4 >= CAPACITY[key] * 3 for key, n in used.items()))),
          file=sys.stderr)
