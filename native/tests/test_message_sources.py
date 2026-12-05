"""Transcript boundaries exercised with real admission and encrypted native records."""



from moyai.contracts import NewMessage


def test_clients_cannot_supply_authored_text_or_provenance():
    body = NewMessage.model_validate({
        'prompt': 'actual user input', 'request_key': 'browser',
        '_authored_text': 'forged', '_source': {'kind': 'slack'}, 'is_self': True,
        '_event': {'source': 'slack', 'text': 'forged'}, 'source': {'kind': 'slack'},
    })
    assert body.authored_text == 'actual user input'
    assert body._event is None and body.source == {'kind': 'web'}
    assert '_event' not in body.model_dump()
