"""The worker pool owns its queues and replicas independently of the HA Services."""
import pytest

from test_chart import named
from test_h1_h2 import EXTERNAL_SQL, failure, objects, render_values


def values(*, scaling=True):
    autoscaling = {'enabled': scaling, 'authenticationRef': 'queue-reader'}
    if scaling:
        autoscaling['maxReplicas'] = 250
    return {
        'application': {'mode': 'highAvailability', 'highAvailability': {
            'installationSecret': 'active-receipt',
            'workerPool': {'enabled': True, 'replicas': 3, 'autoscaling': autoscaling},
        }},
        'installationId': 'team', 'temporal': {'namespace': 'product'},
        'brokerUrl': 'https://broker.example.test', 'config': {'SANDBOX_PROVIDER': 'lambda'},
        'lambdaGuest': {'supervisorSecret': 'supervisor'},
    }


@pytest.mark.parametrize('scaling', [False, True])
def test_fixed_and_autoscaled_pools_are_separate_from_every_ingress(tmp_path, scaling):
    resources = objects(render_values(tmp_path, values(scaling=scaling), example='external'))
    app = named(resources, 'Deployment', 'test-moyai-ha')['spec']
    workers = named(resources, 'Deployment', 'test-moyai-worker')['spec']
    assert app['replicas'] == 2
    pods = workers['template']['spec']
    assert [c['name'] for c in pods['containers']] == ['worker']
    worker, = pods['containers']
    assert worker['command'][-2:] == ['worker', '--separate-worker']
    assert 'supervisor' in {e['valueFrom']['secretKeyRef']['name'] for e in worker['env']}
    assert pods['terminationGracePeriodSeconds'] == 300
    assert pods['initContainers'][-1]['name'] == 'prepare-replica'
    control = {c['name']: c for c in app['template']['spec']['containers']}
    assert 'worker' not in control and control['activation']['command'][-1] == '--separate-worker'
    assert workers['selector'] != app['selector']
    for svc in ('test-moyai', 'test-moyai-broker'):
        assert named(resources, 'Service', svc)['spec']['selector'] == app['selector']['matchLabels']
    assert named(resources, 'PodDisruptionBudget', 'test-moyai-worker')['spec']['selector'] == workers['selector']
    triggers = [r for r in resources if r['kind'] == 'ScaledObject']
    if scaling:
        assert 'replicas' not in workers
        spec = triggers[0]['spec']
        assert spec['scaleTargetRef']['name'] == 'test-moyai-worker'
        assert (spec['minReplicaCount'], spec['maxReplicaCount']) == (3, 250)
        assert {t['metadata']['taskQueue']: t['metadata']['queueTypes'] for t in spec['triggers']} == {
            'team-native-v1': 'workflow,activity',
            **{f'team-native-v1-{q}': 'activity' for q in ('control', 'model', 'tools')},
        }
        assert all(t['metadata']['namespace'] == 'product' and t['metadata']['enableTLS'] == 'true'
                   and t['authenticationRef']['name'] == 'queue-reader' for t in spec['triggers'])
    else:
        assert workers['replicas'] == 3 and not triggers


def test_worker_pool_rejects_invalid_ownership_and_bounds(tmp_path):
    config = values()
    config['application']['mode'] = 'singlePod'
    failure(render_values(tmp_path, config, example='external'), 'requires application.mode=highAvailability')
    config['application']['mode'] = 'highAvailability'
    config['application']['highAvailability']['workerPool']['autoscaling']['maxReplicas'] = 2
    failure(render_values(tmp_path, config, example='external'), 'must be at least workerPool.replicas')


def test_enabling_autoscaling_requires_a_deployment_ceiling(tmp_path):
    config = values(scaling=False)
    config['application']['highAvailability']['workerPool']['autoscaling']['enabled'] = True
    failure(render_values(tmp_path, config, example='external'), 'maxReplicas')


def test_bundled_temporal_and_kubernetes_computers_share_release_scope(tmp_path):
    config = values()
    config.update(config={}, lambdaGuest={}, kubernetesSandbox={
        'enabled': True, 'runtimeClass': 'gvisor', 'image': 'example.test/computer@sha256:' + 'b' * 64,
    })
    config['temporal'].update(bundled=True, replicas=2, persistence=EXTERNAL_SQL)
    config['application']['highAvailability']['workerPool']['autoscaling']['authenticationRef'] = ''
    resources = objects(render_values(tmp_path, config, example='external', extra=('--namespace', 'team')))
    scaler = named(resources, 'ScaledObject', 'test-moyai-worker')
    for trigger in scaler['spec']['triggers']:
        assert trigger['metadata']['endpoint'] == 'test-moyai-temporal.team.svc:7233'
        assert trigger['metadata']['enableTLS'] == 'false' and 'authenticationRef' not in trigger
    policy = named(resources, 'NetworkPolicy', 'test-moyai-computers')
    peer, = policy['spec']['ingress'][0]['from']
    assert peer['namespaceSelector']['matchLabels'] == {'kubernetes.io/metadata.name': 'team'}
    assert peer['podSelector']['matchLabels'] == {'app.kubernetes.io/instance': 'test'}
    assert peer['podSelector']['matchExpressions'][0]['values'] == ['moyai-ha', 'moyai-worker']


def test_existing_ha_release_values_without_worker_pool_keep_local_worker(tmp_path):
    config = values()
    config['application']['highAvailability']['workerPool'] = None
    resources = objects(render_values(tmp_path, config, example='external'))
    roles = named(resources, 'Deployment', 'test-moyai-ha')['spec']['template']['spec']['containers']
    assert 'worker' in {c['name'] for c in roles}
    assert not any(r['metadata']['name'] == 'test-moyai-worker' for r in resources)
