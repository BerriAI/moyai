"""Deletion through the application interface; actual-app proof is separate."""


from test_dispatch_capacity import postgres_database

from moyai.bot_contracts import BotDelete

__all__ = ["postgres_database"]


def deletion(bot):
    return BotDelete(revision=bot.revision, request_key="delete-bot-request", confirm_name=bot.name)
