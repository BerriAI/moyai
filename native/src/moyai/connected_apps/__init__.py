"""LiteLLM connected-app delegation.

Only the trusted broker loads signing keys and decrypts Gateway credentials.
Workflow payloads carry immutable Binding references, never credentials.
"""
