"""Loopback only. No host camera, COM device, user config or external notification."""
from concurrent.futures import ThreadPoolExecutor
import select
from unittest.mock import Mock

import pytest
import app
from backend.config_store import ConfigStore
from tests.test_cloud_hub import auth, connected, until


@pytest.fixture
def pair(monkeypatch, tmp_path):
    monkeypatch.setenv('SMARTLAMP_DEVICE_TOKEN', 'test-device-main')
    monkeypatch.delenv('SMARTLAMP_ACCESS_PASSWORD', raising=False)
    monkeypatch.setattr(app, 'ConfigStore', lambda: ConfigStore(tmp_path/'cfg.json'))
    monkeypatch.setattr('backend.device_link.select_serial_port', lambda **kw: None)
    server = app.create_app(False, cloud_tcp_port=0, devices_path=tmp_path/'devices.json')
    server.testing = True
    a, b = server.test_client(), server.test_client()
    s = server.extensions['smartlamp']
    s['security'].snapshot_dir = tmp_path/'shots'
    s['security'].dispatch_notification = Mock(return_value={'sent': False})
    gateway = s['hub'].cloud_gateway
    gateway.host, gateway.heartbeat_interval, gateway.ack_timeout = '127.0.0.1', 60, 0.35
    token = a.post('/api/devices', json={'name':'B','id':'lamp-b'}).json['token']
    gateway.start()
    try:
        with connected(gateway) as (sa, ra), connected(gateway) as (sb, rb):
            auth(sa, ra, 'lamp-main', 'test-device-main')
            auth(sb, rb, 'lamp-b', token)
            yield a, b, s, sa, ra, sb, rb
    finally:
        s['hub'].close()


def answer(sock, reader, expected, error=False):
    frame = reader.readline().strip()
    assert frame.split(b':', 2)[2] == expected
    seq = frame.split(b':')[1]
    sock.sendall(b'ERR:'+seq+b':OUT_OF_RANGE\n' if error else b'ACK:'+seq+b':OK\n')


def test_c1_switch_during_request(pair):
    a, b, s, sa, ra, sb, rb = pair
    with ThreadPoolExecutor() as pool:
        future = pool.submit(a.post, '/api/lamp', json={'power':True,'cct':5100})
        assert select.select([sa], [], [], 1)[0]
        assert b.post('/api/devices/lamp-b/select', json={}).status_code == 200
        answer(sa, ra, b'POWER:1')
        assert select.select([sa,sb], [], [], 1)[0] == [sa]
        answer(sa, ra, b'CCT:5100')
        assert future.result().json['state']['active_device_id'] == 'lamp-main'
        assert a.get('/api/state').json['active_device_id'] == 'lamp-main'
        with b.get('/api/stream', buffered=False) as stream:
            assert b'"active_device_id": "lamp-b"' in next(stream.response)
        assert not select.select([sb], [], [], .05)[0]


def test_c1_queued_replaced_connection_never_replays_or_falls_back(pair):
    a, b, s, sa, ra, sb, rb = pair
    link = s['device']
    link.enqueue_command('CMD:70:POWER:0\n')
    gateway = s['hub'].cloud_gateway
    gateway.disconnect_device('lamp-main')
    with connected(gateway) as (new, reader):
        auth(new, reader, 'lamp-main', 'test-device-main')
        link.start()
        link.enqueue_command('CMD:71:POWER:1\n')
        assert reader.readline() == b'CMD:71:POWER:1\n'
        new.sendall(b'ACK:71:OK\n')
        gateway.disconnect_device('lamp-b')
        link._connection = Mock(return_value=None)
        assert not link._send_for_device('CMD:72:POWER:1\n', 'lamp-b')
        link._connection.assert_not_called()

@pytest.mark.parametrize('path,body,mode', [
    ('/api/lamp', {'power':False}, 'err'),
    ('/api/lamp', {'power':True, 'cct':4200}, 'partial'),
    ('/api/lamp', {'power':False}, 'timeout'),
    ('/api/lamp', {'power':False}, 'disconnect'),
    ('/api/alarm', {'active':True}, 'err'),
    ('/api/alarm', {'active':False}, 'err'),
    ('/api/security', {'armed':True}, 'err'),
    ('/api/security', {'armed':False}, 'ack'),
])
def test_c2_result(pair, path, body, mode):
    a, _, s, sa, ra, sb, _ = pair
    with ThreadPoolExecutor() as pool:
        f = pool.submit(a.post, path, json=body)
        if mode == 'partial':
            answer(sa, ra, b'POWER:1')
        line = ra.readline()
        assert line.startswith(b'CMD:')
        seq = line.split(b':')[1]
        if mode == 'disconnect':
            s['hub'].cloud_gateway.disconnect_device('lamp-main')
        elif mode != 'timeout':
            sa.sendall(b'ACK:'+seq+b':OK\n' if mode == 'ack' else b'ERR:'+seq+b':OUT_OF_RANGE\n')
        r = f.result(timeout=2)
        assert r.json['ok'] == (mode == 'ack')
        code, status = {'err':(502,'rejected'), 'partial':(502,'partial'), 'timeout':(504,'unknown'),
                        'disconnect':(504,'unknown'), 'ack':(200,'confirmed')}[mode]
        assert r.status_code == code
        assert r.json['result']['status'] == status
        assert r.json['result']['device_id'] == 'lamp-main'
        if mode != 'ack':
            assert r.status_code >= 400 and r.json['error'] and r.json['state']
        if mode == 'partial':
            assert [x['status'] for x in r.json['result']['commands']] == ['confirmed','rejected']
        if path == '/api/security' and mode == 'err':
            assert not s['security'].armed
        assert not select.select([sb], [], [], .02)[0]

@pytest.mark.parametrize('event', ['open_palm','victory','thumb_up','pinch_dim','fist_sos',
                                   'dark','bright','toggle_presence','pinch_demo'])
def test_c3_simulation_isolated(pair, event, monkeypatch):
    a, _, s, sa, _, sb, _ = pair
    from backend.gesture_engine import GestureStateMachine, GESTURES
    now = [0.0]
    monkeypatch.setattr(GestureStateMachine, 'update', time_update(GestureStateMachine.update, now))
    before = a.get('/api/state').json
    if event in GESTURES:
        for i in range(21):
            now[0] = i/10
            response = a.post('/api/sim/event', json={'event':'gesture','gesture':event,
                                                     'active':True,'brightness':62})
            assert response.status_code == 200
    else:
        assert a.post('/api/sim/event', json={'event':event}).status_code == 200
    assert not select.select([sa,sb], [], [], .02)[0]
    s['security'].dispatch_notification.assert_not_called()
    after = a.get('/api/state').json
    for k in ('lamp','security','vision','telemetry_history'):
        assert before[k] == after[k]


def time_update(update, now):
    def wrapper(self, *args, **kwargs):
        return update(self, *args, **dict(kwargs, now=now[0]))
    return wrapper


def test_c4_truth_and_reconnect(pair):
    a, _, s, sa, _, _, _ = pair
    gateway = s['hub'].cloud_gateway
    def state():
        return a.get('/api/state').json
    def unknown():
        data = state()
        assert data['links']['active_transport'] == 'cloud'
        assert all(value is None for value in data['lamp'].values())
        assert data['telemetry_history'] == []
    unknown()
    sa.sendall(b'ACK:333:PONG\n')
    until(lambda: state()['links']['mcu_last_ack'] == 'ACK:333:PONG')
    unknown()
    sa.sendall(s['simulator'].telemetry_line().replace('lux=545','lux=0').encode())
    until(lambda: state()['lamp']['current_lux'] == 0)
    assert [p['lux'] for p in state()['telemetry_history']] == [0]
    sample_time = gateway.device_runtime('lamp-main')['sample_time']
    gateway.monotonic = lambda: sample_time + 3.01
    unknown()
    with connected(gateway) as (new, reader):
        auth(new, reader, 'lamp-main', 'test-device-main')
        unknown()
        assert state()['links']['mcu_last_ack'] is None
        assert state()['links']['mcu_last_telemetry_at'] is None


def test_c1_explicit_target_and_c4_stream(pair):
    import json
    a, b, s, sa, ra, sb, rb = pair
    b.post('/api/devices/lamp-b/select', json={})
    for path in ('/api/state','/api/stream'):
        assert a.get(path+'?device_id=lamp-b').status_code == 409
    assert b.post('/api/lamp', json={'power':True,'device_id':'lamp-main'}).status_code == 409
    assert not select.select([sa,sb], [], [], .02)[0]
    path = '?v=2&device_id=lamp-b'
    data = b.get('/api/state'+path).json
    with b.get('/api/stream'+path, buffered=False) as stream:
        event = json.loads(next(stream.response)[6:])
        assert event['quality'] == data['quality'] == dict(source='cloud',fresh=False,lux_valid=None,mcu_ack=False)
        assert event['active_device_id'] == 'lamp-b'
    assert 'quality' not in a.get('/api/state').json


def test_c2_offline(pair):
    a, b, s, sa, ra, sb, rb = pair
    s['hub'].cloud_gateway.disconnect_device('lamp-main')
    r = a.post('/api/lamp', json={'device_id':'lamp-main','power':False})
    assert r.status_code == 503 and r.json['result']['status'] == 'not_sent'
    assert r.json['error'] and r.json['state']['active_device_id'] == 'lamp-main'




def test_v2_sources_and_duplicates(pair, monkeypatch):
    from types import SimpleNamespace
    a, b, s, sa, ra, sb, rb = pair
    monkeypatch.setattr(app, 'time', SimpleNamespace(monotonic=lambda: now[0]))
    now = [0]
    for i in range(44):
        now[0] = i/10
        source = 'one' if i < 12 else 'two'
        r = a.post('/api/vision/client_gesture',json=dict(gesture='fist_sos',active=True,
                   camera_ready=i!=23,source_id=source,frame_id=min(28,i)))
        assert not r.json['triggered']
        if i in (12,23):
            assert r.json['gesture_progress'] == 0
    assert not select.select([sa,sb], [], [], .01)[0]


def sos(client, monkeypatch, start=0):
    from types import SimpleNamespace
    import time
    for i in range(20):
        monkeypatch.setattr(app,'time',SimpleNamespace(monotonic=lambda: start+i/10))
        t = time.monotonic()
        response = client.post('/api/vision/client_gesture', json=dict(gesture='fist_sos',active=True,
                               camera_ready=True,source_id='cam'+str(start),frame_id=i))
        if response.json['triggered']:
            assert time.monotonic() - t < .25
            return response.json['event_id']
    pytest.fail('no SOS')


def shot(client, event, value=90):
    import base64
    import cv2
    import numpy as np
    ok, data = cv2.imencode('.jpg',np.full((64,64,3),value,np.uint8))
    assert ok
    return client.post('/api/snapshot',json={'image_base64':base64.b64encode(data).decode(),'event_id':event})


def test_v3_async_concurrent_and_cooldown(pair,monkeypatch):
    a,b,s,sa,ra,sb,rb = pair
    s['device'].start()
    notify = s['security'].dispatch_notification
    first = sos(a,monkeypatch)
    answer(sa,ra,b'ALARM:1')
    second = sos(b,monkeypatch,3)
    answer(sa,ra,b'ALARM:1')
    assert first != second and not s['security'].list_snapshots()
    assert shot(b,first).status_code == 400
    other = shot(b,second).json['url']
    url = shot(a,first,45).json['url']
    assert url != other and shot(a,first).status_code == 400
    until(lambda: notify.called)
    assert url in notify.call_args.args[1] and other not in notify.call_args.args[1]
    notify.assert_called_once()


def test_v3_early_timeout_then_immediate_attach_only_archives(monkeypatch):
    from backend.alarm_photos import AlarmPhotos

    photos = AlarmPhotos()
    owner = ('client', 'lamp-main')
    key, capture = photos.issue(owner)
    # The wait times out while the monotonic clock still shows 1 ms left.
    monkeypatch.setattr('backend.alarm_photos.monotonic', lambda: capture.created + 1.999)
    monkeypatch.setattr(capture.ready, 'wait', Mock(return_value=False))
    save = Mock(return_value='/static/snapshots/late.jpg')
    publish = Mock()

    assert capture.notification_url() is None
    assert photos.attach(key, owner, save, publish) == save.return_value
    save.assert_called_once_with()
    publish.assert_not_called()
    assert capture.url is None
    assert not capture.ready.is_set()


def test_v3_missing_then_late(pair,monkeypatch):
    a,_,s,sa,ra,_,_ = pair
    s['device'].start()
    old = a.post('/api/snapshot',json={}).json['url']
    event = sos(a,monkeypatch)
    answer(sa,ra,b'ALARM:1')
    notify = s['security'].dispatch_notification
    until(lambda: notify.called,timeout=3)
    assert old not in notify.call_args.args[1] and '/static/' not in notify.call_args.args[1]
    assert shot(a,event).status_code == 200
    assert a.get('/api/state').json['security']['last_snapshot_url'] is None
    assert len(s['security'].list_snapshots()) == 2
    notify.assert_called_once()


def test_f1_cloud_and_local_invalid_then_zero(pair):
    from backend.protocol import parse_telemetry_line
    from backend.device_link import DeviceLink
    a,_,s,sa,_,_,_ = pair
    tel = s['simulator'].telemetry_line().strip().replace('lux=545','lux=0')
    faulty = tel.replace('TEL:', 'TEL2:')+',lux_valid=0'
    assert parse_telemetry_line(faulty)['lux'] is None
    for bad in [faulty.replace('lux=0','lux=500'),tel+',lux_valid=0',faulty[:-1]+'1']:
        with pytest.raises(ValueError):
            parse_telemetry_line(bad)
    samples = []
    link = DeviceLink(on_telemetry=samples.append)
    for line in (faulty,tel):
        link._receive_frame(line,'serial')
        sa.sendall((line+'\n').encode())
        until(lambda: a.get('/api/state?v=2').json['quality']['lux_valid'] is (line==tel))
        assert a.get('/api/state').json['lamp']['current_lux'] == samples[-1]['lux']
    assert [x['lux'] for x in samples] == [None,0]


def test_c1_security_and_photos_do_not_leak_between_devices(pair):
    a,b,s,sa,ra,sb,rb = pair
    b.post('/api/devices/lamp-b/select',json={})
    with ThreadPoolExecutor() as pool:
        f = pool.submit(b.post,'/api/security',json={'armed':True,'device_id':'lamp-b'})
        answer(sb,rb,b'ARM:1')
        assert f.result().json['state']['security']['armed'] is True
    b.post('/api/snapshot',json={})
    a_state = a.get('/api/state').json['security']
    assert a_state['intrusion_state'] == 'idle'
    assert a_state['last_snapshot_url'] is None
    assert not s['security'].armed


def test_c2_no_hardware_demo_vs_named_serial(tmp_path,monkeypatch):
    store = ConfigStore(tmp_path/'cfg.json')
    monkeypatch.setattr(app,'ConfigStore',lambda:store)
    monkeypatch.delenv('SMARTLAMP_CLOUD_TCP_PORT',raising=False)
    monkeypatch.delenv('SMARTLAMP_ACCESS_PASSWORD',raising=False)
    server = app.create_app(False,devices_path=tmp_path/'devices.json')
    try:
        c = server.test_client()
        demo = c.post('/api/lamp?v=2',json={'brightness':90,'mode':'NIGHT'}).json
        assert demo['result']['status']=='simulated' and demo['state']['lamp']['brightness']==18
        assert demo['state']['quality']['source']=='demo'
        server.extensions['smartlamp']['device'].configure(serial_port='COM77')
        r = c.post('/api/lamp?v=2',json={'power':True})
        assert r.status_code == 503 and r.json['state']['quality']['source']=='offline'
        assert r.json['state']['lamp']['power'] is None
    finally:
        server.extensions['smartlamp']['hub'].close()


def test_c4_local_ack_without_telemetry(tmp_path,monkeypatch):
    from backend.device_link import DeviceLink
    from backend.state import SmartLampHub
    hub = SmartLampHub(ConfigStore(tmp_path/'cfg.json'))
    link = DeviceLink()
    hub.attach_device_link(link)
    link._serial = Mock()
    link._serial_ready = True
    assert hub.get_snapshot()['lamp']['presence'] is None
    link._receive_frame(hub.simulator.telemetry_line(),'serial',link._serial)
    assert hub.get_snapshot(enhanced=True)['quality']['fresh']
    link._disconnect('serial',link._serial)
    assert hub.get_snapshot()['lamp']['brightness'] is None
    link._serial = Mock()
    link._serial_ready = True
    assert hub.get_snapshot()['lamp']['current_lux'] is None
    link.close()


def test_c1_coalesce_does_not_replace_another_devices_queue(pair):
    a,b,s,sa,ra,sb,rb = pair
    link = s['device']
    for seq, target in enumerate(('lamp-main','lamp-b','lamp-main'),1):
        link.enqueue_command(f'CMD:{seq}:BRIGHT:{seq*10}\n',coalesce_key='BRIGHT',target=link.bind(target))
    link.start()
    answer(sa,ra,b'BRIGHT:30')
    answer(sb,rb,b'BRIGHT:20')
    assert not select.select([sa,sb],[],[],.02)[0]


def test_c4_heartbeat_without_tel(pair):
    a,_,s,sa,ra,_,_ = pair
    with ThreadPoolExecutor() as pool:
        f = pool.submit(s['device'].send_command,'CMD:70:PING\n')
        assert ra.readline() == b'CMD:70:PING\n'
        sa.sendall(b'ACK:70:PONG\n')
        assert f.result()
    state = a.get('/api/state?v=2').json
    assert state['quality'] == dict(source='cloud',fresh=False,lux_valid=None,mcu_ack=True)
    assert state['lamp']['current_lux'] is None

@pytest.mark.parametrize('kind',['esp32','serial'])
def test_c4_open_local_socket_without_ack_is_not_demo(tmp_path,kind):
    from backend.device_link import DeviceLink
    from backend.state import SmartLampHub
    hub = SmartLampHub(ConfigStore(tmp_path/'cfg.json'))
    device = DeviceLink()
    hub.attach_device_link(device)
    connection = Mock()
    setattr(device,'_tcp' if kind=='esp32' else '_serial',connection)
    initial = hub.get_snapshot(enhanced=True)
    assert not initial['links']['demo_mode'] and initial['lamp']['current_lux'] is None
    assert not initial['links']['esp32_connected']
    device._receive_frame(hub.simulator.telemetry_line().replace('lux=545','lux=29'),kind,connection)
    state = hub.get_snapshot(enhanced=True)
    assert state['quality']['source'] == kind and state['lamp']['current_lux']==29
    assert not state['quality']['mcu_ack']
    device.close()
