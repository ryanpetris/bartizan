import json
import threading


MAX_BYTES = 1024 * 1024

emit_lock = threading.Lock()


def emit(message):
    data = json.dumps(message, ensure_ascii=True)
    if len(data) > MAX_BYTES:
        raise ValueError("Session message is too large")
    with emit_lock:
        print(data, flush=True)


def emit_snapshot(sources, sessions, errors):
    def part():
        return dict(type="sessions.snapshot", more=True, sources=[], sessions=[], errors=[])

    message = part()
    overhead = size = len(json.dumps(message))
    for field, values in (("sources", sources), ("sessions", sessions), ("errors", errors)):
        for value in values:
            length = len(json.dumps(value))
            # json.dumps separates array entries with a comma and a space.
            separator = 2 if message[field] else 0
            if size + separator + length > MAX_BYTES:
                emit(message)
                message = part()
                size, separator = overhead, 0
            message[field].append(value)
            size += separator + length
    del message["more"]
    emit(message)
