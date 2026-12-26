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
package = load('home_assistant/packages/uhf_server.yaml')
dashboard = load('home_assistant/dashboard/uhf-dashboard.yaml')
view = load('home_assistant/dashboard/uhf-view.yaml')
assert dashboard['views'] == [view], 'Dashboard and existing-dashboard view differ'
def slug(value): return re.sub(r'[^a-z0-9]+', '_', value.lower()).strip('_')
entities = {'sensor.uhf_monitor'}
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

for key, val in walk(dashboard):
    if key == 'entity': assert val in entities, val
for key, val in walk(package):
    if key == 'unique_id': assert val.startswith('uhf_addon_')
assert package['rest'][0]['headers']['X-UHF-Monitor-Token'] == 'uhf_monitor_token'

attrs = dict(status='online', disk_ok=True, scan_ok=True, disk_total_gib=128, disk_free_gib=40,
             disk_used_gib=88, disk_used_percent=68.8, recording_folders=1, recording_storage_gib=4.0,
             uhf_version='2.3.0', addon_version='0.1.1', last_scan='2026-12-26T12:00:00Z',
             recordings_directory='/media/uhf', commercial_detection=False, single_file_recordings=False,
             recent_recordings=[dict(name='example folder', format='HLS', size_mib=4096, modified='2026-12-26T11:00:00Z')])

def render(status, data):
    states = dict.fromkeys(entities, 'unavailable')
    states['sensor.uhf_monitor'] = status
    env = Environment(undefined=StrictUndefined)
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
    cards = [env.from_string(val).render() for key,val in walk(dashboard) if key == 'content']
    return states, '\n'.join(cards)
states, rendered = render('online', attrs)
assert states['sensor.uhf_recording_folders'] == '1' and states['binary_sensor.uhf_server_online'] == 'on'
assert 'example folder' in rendered and 'Online' in rendered
states, rendered = render('online', {**attrs, 'recording_folders':0, 'recent_recordings':[], 'disk_used_percent':95})
assert 'No recording folders' in rendered and 'Disk space is low' in rendered
states, rendered = render('unavailable', {})
assert states['sensor.uhf_disk_free'] == 'unavailable' and 'Monitoring unavailable' in rendered
states, rendered = render('online', {**attrs, 'scan_ok':False, 'recent_recordings':None})
assert states['sensor.uhf_recording_folders'] == 'unavailable' and 'Waiting for a successful' in rendered
print(f'YAML and Jinja validated: {len(entities)} entities; online, empty, low-storage, offline and scan-error states.')
