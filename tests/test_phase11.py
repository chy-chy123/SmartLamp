"""Phase 1.1: isolated Flask sessions, synthetic time and two loopback lamps."""
from concurrent.futures import ThreadPoolExecutor
import select
from types import SimpleNamespace

import pytest

import app
from backend.config_store import ConfigStore
from tests.test_reliability import answer, pair, shot


CONFIG = ('/api/config', '/api/vision/config')
GESTURE = '/api/vision/client_gesture'


@pytest.mark.parametrize('path', CONFIG)
def test_config_checks_every_target_before_any_side_effect(pair, path):
    c, _, s, a, _, b, _ = pair
    assert c.post('/api/devices/lamp-b/select', json={}).status_code == 200
    before = s['store'].save({'min_confidence': .72})
    original = s['store'].path.read_bytes()
    for suffix, fields in [('', {}), ('', {'device_id': 'lamp-main'}),
                           ('?device_id=lamp-b', {'device_id': 'lamp-main'}),
                           ('?device_id=lamp-b&device_id=lamp-main', {})]:
        payload = dict(fields, interaction_mode='auto', min_confidence=.87)
        if path == '/api/config':
            payload['serial_port'] = 'COM70'
        r = c.post(path + suffix, json=payload)
        assert r.status_code == 409 and not r.json['ok']
        assert r.json['state']['active_device_id'] == 'lamp-b'
        assert s['store'].path.read_bytes() == original
        assert s['device'].requested_serial_port == before['serial_port']
        assert c.get('/api/state').json['vision']['interaction_mode'] == 'gesture'
        assert not select.select([a, b], [], [], .02)[0]
    assert c.post(path, json={'min_confidence': .9}).status_code == 409
    assert s['store'].path.read_bytes() == original
    assert c.post('/api/config', json={}).status_code == 200


@pytest.mark.parametrize('path', CONFIG)
@pytest.mark.parametrize('via_query', [False, True])
def test_bound_config_goes_only_to_selected_lamp(pair, path, via_query):
    c, _, s, a, _, b, reader = pair
    c.post('/api/devices/lamp-b/select', json={})
    fields = {'interaction_mode': 'auto'}
    if via_query:
        path += '?device_id=lamp-b'
    else:
        fields['device_id'] = 'lamp-b'
    with ThreadPoolExecutor() as pool:
        job = pool.submit(c.post, path, json=fields)
        assert select.select([a, b], [], [], 1)[0] == [b]
        answer(b, reader, b'MODE:AUTO')
        assert job.result().status_code == 200
    assert not select.select([a, b], [], [], .02)[0]
    assert 'device_id' not in s['store'].path.read_text(encoding='utf8')
    assert s['store'].load()['interaction_mode'] == 'auto'


def test_explicit_config_path_and_single_lamp_compatibility(tmp_path, monkeypatch):
    cfg = tmp_path/'isolated.json'
    monkeypatch.setenv('SMARTLAMP_CONFIG_PATH', str(cfg))
    monkeypatch.delenv('SMARTLAMP_ACCESS_PASSWORD', raising=False)
    monkeypatch.delenv('SMARTLAMP_CLOUD_TCP_PORT', raising=False)
    assert ConfigStore().path == cfg
    assert ConfigStore(tmp_path/'other.json').path == tmp_path/'other.json'
    server = app.create_app(False, devices_path=tmp_path/'devices.json')
    try:
        c = server.test_client()
        assert c.post('/api/vision/config', json={'interaction_mode':'auto'}).status_code == 200
        assert c.post('/api/config?device_id=wrong', json={'interaction_mode':'manual'}).status_code == 409
        assert ConfigStore(cfg).load()['interaction_mode'] == 'auto'
    finally:
        server.extensions['smartlamp']['hub'].close()


def frame(c, source, number, ready=True, **extra):
    data = dict(gesture='fist_sos' if ready else None, active=ready, camera_ready=ready,
                source_id=source, frame_id=number, device_id='lamp-main')
    data.update(extra)
    return c.post(GESTURE, json=data)


@pytest.fixture
def clock(monkeypatch):
    now = [0.0]
    monkeypatch.setattr(app, 'time', SimpleNamespace(monotonic=lambda: now[0]))
    return now


def test_reload_new_source_ignores_old_stop_and_old_frames(pair, clock):
    c, _, s, a, reader, b, _ = pair
    s['device'].start()
    assert frame(c, 'old', 999).status_code == 200
    assert frame(c, 'old', 1000, False).status_code == 200
    events = []
    for i in range(22):
        clock[0] = 1 + i/10
        r = frame(c, 'fresh', i).json
        if i in (5, 10, 15):
            old = frame(c, 'old', 1000+i, ready=i==10).json
            assert not old['triggered'] and old['state']['vision']['camera_ready']
            assert old['state']['vision']['gesture_progress'] == r['gesture_progress']
        if r['triggered']:
            events.append(i)
            assert shot(c, r['event_id']).status_code == 200
    assert events == [18]
    answer(a, reader, b'ALARM:1')
    assert not select.select([a,b], [], [], .03)[0]


def test_invalid_frame_cannot_take_over_or_poison_sequence(pair, clock):
    c = pair[0]
    frame(c, 'original', 4)
    clock[0] = .1
    assert frame(c, 'original', 900, gesture='bad').status_code == 400
    assert frame(c, 'invalid', 0, gesture='pinch_dim', brightness=101).status_code == 400
    assert frame(c, 'original', 5).json['gesture_progress'] > 0
    assert frame(c, '   ', 0).status_code == 400
    assert frame(c, 'original', True).status_code == 400


def test_no_rewind_on_gap_and_duplicate_does_not_extend_hold(pair, clock):
    c = pair[0]
    frame(c, 'one', 25)
    clock[0] = 1
    for i in range(21):
        clock[0] += .1
        r = frame(c, 'one', i).json
        assert r['gesture_progress'] == 0 and not r['triggered']
    assert frame(c, 'one', 26).json['gesture_progress'] == 0
    clock[0] += .2
    assert frame(c, 'one', 26).json['triggered'] is None
    clock[0] += .15
    assert frame(c, 'one', 27).json['gesture_progress'] == 0


def test_selection_and_mode_roundtrip_break_hold(pair, clock):
    c = pair[0]
    frame(c, 'same', 0)
    clock[0] = .1
    assert frame(c, 'same', 1).json['gesture_progress'] > 0
    for target in ('lamp-b','lamp-main'):
        assert c.post('/api/devices/'+target+'/select', json={}).status_code == 200
    clock[0] = .2
    assert frame(c, 'same', 2).json['gesture_progress'] == 0
    frame(c, 'new', 0)
    for mode in ('manual','gesture'):
        assert c.post('/api/config?device_id=lamp-main', json={'interaction_mode':mode}).status_code == 200
    clock[0] = .3
    assert frame(c, 'new', 1).json['gesture_progress'] == 0


def test_source_is_not_an_authentication_credential(tmp_path, monkeypatch, clock):
    monkeypatch.setenv('SMARTLAMP_ACCESS_PASSWORD', 'test-only')
    monkeypatch.setattr(app, 'ConfigStore', lambda: ConfigStore(tmp_path/'cfg.json'))
    server = app.create_app(False, devices_path=tmp_path/'devices.json')
    try:
        c, second = server.test_client(), server.test_client()
        for client in (c, second):
            assert frame(client, 'same', 1).status_code == 401
            assert client.post('/api/config', json={'interaction_mode':'auto'}).status_code == 401
            assert client.post('/api/auth/login', json={'password':'test-only'}).status_code == 200
        frame(c, 'same', 50)
        clock[0] = .1
        assert frame(second, 'same', 1).json['gesture_progress'] == 0
        assert frame(c, 'same', 51).json['gesture_progress'] > 0
        assert frame(c, 'same', 52, device_id='wrong').status_code == 409
        c.post('/api/auth/logout')
        assert frame(c, 'same', 53).status_code == 401
        c.post('/api/auth/login', json={'password':'test-only'})
        clock[0] = .2
        assert frame(c, 'same', 54).json['gesture_progress'] == 0
    finally:
        server.extensions['smartlamp']['hub'].close()


def test_legacy_or_unknown_stop_cannot_displace_camera(pair, clock):
    c = pair[0]
    frame(c, 'current', 0)
    clock[0] = .1
    progress = frame(c, 'current', 1).json['gesture_progress']
    assert progress > 0
    for body in (dict(gesture=None, active=False, camera_ready=False),
                 dict(gesture=None, active=False, camera_ready=False, source_id='other', frame_id=99),
                 dict(gesture='open_palm', active=True)):
        response = c.post(GESTURE, json=body).json
        assert response['triggered'] is None
        assert response['state']['vision']['camera_ready']
        assert response['state']['vision']['gesture_progress'] == progress
    clock[0] = .2
    assert frame(c, 'current', 2).json['gesture_progress'] > progress
    assert frame(c, 'current', 3, False).json['gesture_progress'] == 0
    clock[0] = .25
    assert frame(c, 'current', 4).json['gesture_progress'] == 0


def test_deleted_lamp_recreated_without_previous_source_watermark(pair, clock):
    c, _, s, *_ = pair
    c.post('/api/devices/lamp-b/select', json={})
    frame(c, 'cam', 500, device_id='lamp-b')
    assert c.delete('/api/devices/lamp-b').status_code == 200
    assert c.post('/api/config', json={'interaction_mode': 'auto'}).status_code == 409
    assert not s['store'].path.exists()
    assert c.post('/api/devices', json={'id': 'lamp-b', 'name': 'Replacement'}).status_code == 201
    c.post('/api/devices/lamp-b/select', json={})
    assert frame(c, 'cam', 0, device_id='lamp-b').json['gesture_progress'] == 0
    clock[0] = .1
    assert frame(c, 'cam', 1, device_id='lamp-b').json['gesture_progress'] > 0


def test_config_without_target_blocked_in_local_multilamp(tmp_path, monkeypatch):
    store = ConfigStore(tmp_path/'local.json')
    monkeypatch.setattr(app, 'ConfigStore', lambda: store)
    monkeypatch.delenv('SMARTLAMP_CLOUD_TCP_PORT', raising=False)
    monkeypatch.delenv('SMARTLAMP_ACCESS_PASSWORD', raising=False)
    server = app.create_app(False, devices_path=tmp_path/'devices.json')
    try:
        c = server.test_client()
        assert c.post('/api/devices', json={'name':'Second'}).status_code == 201
        for path in CONFIG:
            assert c.post(path, json={'interaction_mode':'auto'}).status_code == 409
        assert not store.path.exists()
    finally:
        server.extensions['smartlamp']['hub'].close()
