"""Shared provider validation error.

Kept out of the catalog module so the search catalog can raise it without
importing the catalog while the catalog is still loading.
"""


class ProviderInputError(Exception):
    def __init__(self, code: str) -> None:
        self.code = code
        super().__init__(code)
