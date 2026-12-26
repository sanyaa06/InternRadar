from abc import ABC, abstractmethod
from app.schemas.opportunity import StructuredExtraction


class ProviderError(Exception):
    def __init__(self, code: str, status: int, message: str):
        super().__init__(message)
        self.code = code
        self.status = status


class ProviderQuotaError(Exception):
    """The provider rejected the request because of quota or rate limiting."""


class ProviderConfigurationError(RuntimeError):
    """The local provider is missing its key or SDK."""


class AIProvider(ABC):
    @property
    @abstractmethod
    def name(self) -> str: ...

    @property
    @abstractmethod
    def model(self) -> str: ...

    @abstractmethod
    async def extract(self, prompt: str) -> StructuredExtraction: ...
