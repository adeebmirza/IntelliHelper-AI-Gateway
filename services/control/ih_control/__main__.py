"""Process entrypoint. Loads the master key, then serves the public API."""

import os
import sys

import uvicorn

from ih_control.keys import MasterKeyError, load_master_key


def main() -> None:
    path = os.environ.get("IH_MASTER_KEY_FILE")
    if not path:
        print("IH_MASTER_KEY_FILE is required", file=sys.stderr)
        sys.exit(1)
    try:
        load_master_key(path)
    except MasterKeyError as err:
        print(err, file=sys.stderr)
        sys.exit(1)
    uvicorn.run("ih_control.main:app", host="0.0.0.0", port=8000)


if __name__ == "__main__":
    main()
