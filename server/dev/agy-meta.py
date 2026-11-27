import json

path = "/root/.gemini/antigravity-cli/cache/conversation_metadata.json"
with open(path, encoding="utf8") as handle:
    metadata = json.load(handle)

entries = metadata.get("conversations", {})
print("entry keys:", sorted({key for value in entries.values() for key in value}))
print(
    "summary keys:",
    sorted(
        {
            key
            for value in entries.values()
            if value.get("summary")
            for key in value["summary"]
        }
    ),
)
print("count:", len(entries))
for key, value in list(entries.items())[:5]:
    summary = value.get("summary") or {}
    print(
        key,
        "internal=",
        value.get("is_internal"),
        "title=",
        summary.get("Title"),
        "preview=",
        summary.get("Preview"),
        "steps=",
        summary.get("NumSteps"),
    )
