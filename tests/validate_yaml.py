"""Check the shipped YAML structure, entity links and Jinja template rendering.
This does not replace a real Home Assistant configuration check."""
from pathlib import Path
from datetime import datetime, timezone
import re
import yaml
from jinja2 import Environment, StrictUndefined

ROOT = Path(__file__).resolve().parents[1]
class Loader(yaml.SafeLoader): pass
Loader.add_constructor('!secret', lambda loader, node: loader.construct_scalar(node))
def load(file): return yaml.load((ROOT / file).read_text(), Loader=Loader)
config = load('uhf_server/config.yaml')
assert set(config['arch']) == {'aarch64', 'amd64'}
assert config['ports']['8099/tcp'] is None and config['ports']['8000/tcp'] == 8000
assert config['ingress'] is True and config['ingress_port'] == 8100 and '8100/tcp' not in config['ports']
assert config['panel_admin'] is True and 'webui' not in config
assert set(config['schema']) == set(config['options'])
translations = load('uhf_server/translations/en.yaml')
assert set(translations['configuration']) == set(config['schema'])
assert set(translations['network']) == set(config['ports'])
for key, entry in translations['configuration'].items():
    assert entry.get('name') and entry.get('description'), key
assert set(translations['configuration']['ingress_auto_login_users']['fields']) == set(config['schema']['ingress_auto_login_users'][0])
assert config['stage'] == 'stable'
version = config['version']
monitor_source = (ROOT / 'uhf_server/monitor.mjs').read_text()
docker_source = (ROOT / 'uhf_server/Dockerfile').read_text()
upstream_version = re.search(r"^export const UHF_VERSION = '([^']+)';", monitor_source, re.M)[1]
assert f"export const ADDON_VERSION = '{version}';" in monitor_source
assert f'io.hass.version="{version}"' in docker_source
assert re.search(r'^FROM swapplications/uhf-server:' + re.escape(upstream_version) + r'(?:@sha256:[a-f0-9]{64})?$', docker_source, re.M)
assert (ROOT / 'README.md').read_text().splitlines()[0].endswith('v' + version)
assert re.search(r'^## ' + re.escape(version) + r'\b', (ROOT / 'uhf_server/CHANGELOG.md').read_text(), re.M)
assert config['options']['plex_export_min_free_gib'] == 2

package = load('home_assistant/packages/uhf_server.yaml')
dashboard = load('home_assistant/dashboard/uhf-dashboard.yaml')
view = load('home_assistant/dashboard/uhf-view.yaml')
compact = load('home_assistant/dashboard/uhf-card.yaml')
assert dashboard['views'] == [view], 'Dashboard and existing-dashboard view differ'
def slug(value): return re.sub(r'[^a-z0-9]+', '_', value.lower()).strip('_')
entities = {'sensor.uhf_monitor'}
entities.update('input_text.' + key for key in package.get('input_text', {}))
entities.update('input_boolean.' + key for key in package.get('input_boolean', {}))
entities.update('script.' + key for key in package.get('script', {}))
for block in package['template']:
    for domain, sensors in block.items():
        for sensor in sensors:
            entities.add(domain + '.' + slug(sensor['name']))

def walk(obj):
    if isinstance(obj, dict):
        for k, v in obj.items():
            yield k, v
            yield from walk(v)
    if isinstance(obj, list):
        for v in obj: yield from walk(v)

for key, val in walk([dashboard, compact]):
    if key == 'entity': assert val in entities, val
for key, val in walk(package):
    if key == 'unique_id': assert val.startswith('uhf_addon_')
assert package['rest'][0]['headers']['X-UHF-Monitor-Token'] == 'uhf_monitor_token'

attrs = dict(status='online', disk_ok=True, scan_ok=True, disk_total_gib=128, disk_free_gib=40,
             disk_used_gib=88, disk_used_percent=68.8, recording_folders=1, recording_storage_gib=4.0,
             uhf_version='2.3.0', addon_version='0.1.2', uptime_seconds=731, cpu_percent=150.4, memory_mib=247.1,
             disk_status='ok', scan_status='ok', last_recording_modified='2026-12-26T11:00:00Z', last_scan='2026-12-26T12:00:00Z',
             recordings_directory='/media/uhf', commercial_detection=False, single_file_recordings=False,
             recent_recordings=[dict(name='example folder', format='HLS', size_mib=4096, modified='2026-12-26T11:00:00Z')])

def render(status, data, mobile=''):
    states = dict.fromkeys(entities, 'unavailable')
    states['sensor.uhf_monitor'] = status
    states['input_text.uhf_mobile_notify_action'] = mobile
    env = Environment(undefined=StrictUndefined)
    env.filters['regex_match'] = lambda value, pattern: bool(re.match(pattern, value))
    env.globals.update(states=lambda entity: states.get(entity,'unknown'),
        is_state=lambda entity, state: states.get(entity) == state,
        state_attr=lambda entity, key: data.get(key) if entity == 'sensor.uhf_monitor' else None,
        has_value=lambda entity: states.get(entity) not in ('unknown','unavailable',None),
        as_datetime=lambda value: datetime.fromisoformat(value.replace('Z','+00:00')),
        as_local=lambda value: value.astimezone(timezone.utc))
    for block in package['template']:
        for domain, sensors in block.items():
            for sensor in sensors:
                entity = domain + '.' + slug(sensor['name'])
                available = env.from_string(sensor.get('availability','True')).render() == 'True'
                states[entity] = env.from_string(sensor['state']).render() if available else 'unavailable'
                if domain == 'binary_sensor' and available:
                    states[entity] = 'on' if states[entity] == 'True' else 'off'
    cards = [env.from_string(val).render() for key,val in walk([dashboard,compact]) if key == 'content']
    return states, '\n'.join(cards)
states, rendered = render('online', attrs)
assert states['sensor.uhf_recording_folders'] == '1' and states['binary_sensor.uhf_server_online'] == 'on'
assert 'example folder' in rendered and 'Online' in rendered
assert states['sensor.uhf_uptime'] == '731'
assert states['sensor.uhf_container_cpu'] == '150.4'
assert states['sensor.uhf_container_memory'] == '247.1'
assert states['sensor.uhf_last_recording_modified'] == '2026-12-26T11:00:00Z'
assert states['binary_sensor.uhf_server_problem'] == 'off'
assert states['binary_sensor.uhf_library_scan_problem'] == 'off'
assert 'enter your' in rendered
_, rendered = render('online', attrs, 'notify.mobile_app_marks_iphone')
assert 'Phone action set' in rendered
states, rendered = render('online', {**attrs, 'recording_folders':0, 'recent_recordings':[], 'disk_used_percent':95, 'last_recording_modified':None})
assert 'No recording folders' in rendered and 'Disk space is low' in rendered
assert states['sensor.uhf_last_recording_modified'] == 'unavailable'
states, rendered = render('unavailable', {})
assert states['sensor.uhf_disk_free'] == 'unavailable' and 'Monitoring unavailable' in rendered
assert states['binary_sensor.uhf_server_problem'] == 'on'
assert states['sensor.uhf_container_cpu'] == 'unavailable'
states, rendered = render('online', {**attrs, 'scan_ok':False, 'recent_recordings':None, 'scan_status':'error', 'disk_status':'error'})
assert states['sensor.uhf_recording_folders'] == 'unavailable' and 'Waiting for a successful' in rendered
assert states['binary_sensor.uhf_library_scan_problem'] == 'on'
assert states['binary_sensor.uhf_storage_access_problem'] == 'on'
old_attrs = {k:v for k,v in attrs.items() if k not in ('cpu_percent','memory_mib','uptime_seconds','disk_status','scan_status','last_recording_modified')}
states, rendered = render('online', old_attrs)
assert states['sensor.uhf_container_memory'] == 'unavailable'
assert states['binary_sensor.uhf_library_scan_problem'] == 'unavailable'
states, rendered = render('online', {**attrs, 'scan_status':'pending','disk_status':'pending','cpu_percent':None})
assert states['binary_sensor.uhf_library_scan_problem'] == 'unavailable'
assert states['sensor.uhf_container_cpu'] == 'unavailable'
# Validate alert routing and templated action guard without contacting a phone.
from types import SimpleNamespace
env = Environment(undefined=StrictUndefined)
env.filters['regex_match'] = lambda value, pattern: bool(re.match(pattern, value))
notify_script = package['script']['uhf_send_alert']['sequence']
guard = env.from_string(notify_script[2]['value_template'])
for mobile in ('', 'unknown', 'notify.notify', 'light.turn_on', 'notify.mobile_app_'):
    assert guard.render(mobile_action=mobile) == 'False'
assert guard.render(mobile_action='notify.mobile_app_iphone') == 'True'
automation = package['automation'][0]
repeat = automation['actions'][0]['repeat']
branches = repeat['sequence'][0]['choose']
on = env.from_string(branches[0]['conditions'][0]['value_template'])
off = env.from_string(branches[1]['conditions'][0]['value_template'])
for item in repeat['for_each']:
    assert item['entity'] in entities and item['latch'] in entities
    for state, latch, elapsed, expected_on, expected_off in [
            ('on','off',item['delay']-1,False,False),
            ('on','off',item['delay'],True,False),
            ('on','on',1000,False,False),
            ('off','on',59,False,False),
            ('off','on',60,False,True),
            ('off','off',1000,False,False),
            ('unavailable','on',1000,False,False)]:
        values = {item['entity']: state, item['latch']: latch}
        now = 10000
        context = dict(repeat=SimpleNamespace(item=item),
            is_state=lambda entity, value: values.get(entity) == value,
            states={item['entity']: SimpleNamespace(last_changed=now-elapsed)},
            now=lambda: now, as_timestamp=lambda value: value)
        assert (on.render(**context) == 'True') == expected_on
        assert (off.render(**context) == 'True') == expected_off
    context = dict(repeat=SimpleNamespace(item=item))
    data = branches[0]['sequence'][0]['data']
    assert env.from_string(data['alert_id']).render(**context) == 'uhf_' + item['key']
    assert env.from_string(data['alert_title']).render(**context) == item['title']
    assert env.from_string(data['alert_message']).render(**context) == item['message']
    assert env.from_string(branches[1]['sequence'][0]['data']['notification_id']).render(**context) == 'uhf_' + item['key']
print(f'YAML and Jinja validated: {len(entities)} entities; online, empty, low-storage, offline and scan-error states.')


new_attrs={**attrs,'recording_active_count':2,'recording_upcoming_count':3,'recording_completed_count':4,
           'recording_failed_count':1,'recording_stopped_count':0,'recording_unknown_count':1,'recording_duplicate_count':1,
           'recording_api_status':'ok','activity_history_status':'ok','activity_sequence':12}
new_states,_=render('online',new_attrs)
assert new_states['sensor.uhf_active_recording_count']=='2'
assert new_states['binary_sensor.uhf_potential_duplicate_recordings']=='on'
assert new_states['binary_sensor.uhf_recording_api_problem']=='off'
offline,_=render('unavailable',{})
assert offline['binary_sensor.uhf_monitoring_feed_problem']=='on'
assert offline['binary_sensor.uhf_dvr_offline']=='unavailable'
assert offline['sensor.uhf_active_recording_count']=='unavailable'
active_bad,_=render('online',{**attrs,'recording_api_status':'error'})
assert active_bad['binary_sensor.uhf_recording_api_problem']=='on'
assert active_bad['sensor.uhf_active_recording_count']=='unavailable'
for item in repeat['for_each']:
    assert item['mute'] in entities
    values={item['entity']:'on',item['latch']:'off',item['mute']:'on'}
    assert on.render(repeat=SimpleNamespace(item=item),is_state=lambda e,v:values.get(e)==v,
        states={item['entity']:SimpleNamespace(last_changed=0)},now=lambda:10000,as_timestamp=lambda v:v)=='False'
activity_automation=next(a for a in package['automation'] if a['id']=='uhf_activity_notification_v1')
titles=activity_automation['actions'][0]['variables']['titles']
for kind in titles:
    assert 'input_boolean.uhf_notify_'+kind in entities
assert 'input_text.uhf_activity_cursor' in entities
print('Activity reporting, independent monitor health, and notification helpers validated.')

storage_states,_=render('online',{**attrs,'plex_export_storage_status':'low','plex_export_free_gib':1.5,
    'plex_export_finalized_gib':12.6,'plex_export_deferred':2,'plex_export_temporary_count':1})
assert storage_states['binary_sensor.uhf_plex_storage_low']=='on'
assert storage_states['sensor.uhf_plex_disk_free']=='1.5'
assert storage_states['sensor.uhf_plex_deferred_conversions']=='2'
assert storage_states['sensor.uhf_plex_temporary_files']=='1'
assert offline['sensor.uhf_plex_disk_free']=='unavailable'
stale,_=render('unavailable',{**attrs,'plex_export_storage_status':'ok','plex_export_free_gib':5})
assert stale['sensor.uhf_plex_disk_free']=='unavailable' and stale['binary_sensor.uhf_plex_storage_low']=='unavailable'
test_action=package['script']['uhf_test_alert']['sequence'][1]
assert test_action['choose'][1]['sequence'][-1]['error'] is True
assert test_action['default'][0]['action']=='{{ mobile_action }}'
assert not test_action['default'][0].get('continue_on_error',False)
print('Plex capacity, notification validation, and synchronized release versions validated.')
