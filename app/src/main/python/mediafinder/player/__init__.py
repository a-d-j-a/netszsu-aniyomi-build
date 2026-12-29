"""A small local media server with a touch-friendly web player."""

from .server import MediaLibrary, MediaItem, serve

__all__ = ["MediaLibrary", "MediaItem", "serve"]
