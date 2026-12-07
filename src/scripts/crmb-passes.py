"""Passes made by the Boutique app's OWN signer (CRM-B inventory_app/scaleezy/client.py), read only,
with Django stubbed. Prints JSON: the public key and passes for POS to check."""
import sys, types, json, importlib.util, time
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.hazmat.primitives import serialization

key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
priv = key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()).decode()
pub = key.public_key().public_bytes(serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo).decode()

settings = types.SimpleNamespace(SCALEEZY_PRIVATE_KEY=priv, SCALEEZY_KEY_ID='crmb-test-kid', SCALEEZY_TENANT_PREFIX='test-',
                                 SCALEEZY_BASE_URL='http://127.0.0.1:9', SCALEEZY_TIMEOUT=5)
for name in ['django', 'django.conf', 'django.db', 'requests']:
    sys.modules[name] = types.ModuleType(name)
sys.modules['django.conf'].settings = settings
sys.modules['django.db'].connection = types.SimpleNamespace(schema_name='swathy')

root = sys.argv[1]
pkg = types.ModuleType('scaleezy'); pkg.__path__ = [root]; sys.modules['scaleezy'] = pkg
for mod in ['errors', 'client']:
    spec = importlib.util.spec_from_file_location(f'scaleezy.{mod}', f'{root}/{mod}.py')
    m = importlib.util.module_from_spec(spec); sys.modules[f'scaleezy.{mod}'] = m; spec.loader.exec_module(m)
client = sys.modules['scaleezy.client']

class User:  # a Django user, as their _person() reads it
    pk = 42; username = 'lakshmi'; is_authenticated = True
    def get_full_name(self): return 'Lakshmi Reddy'

tenant = client.tenant_name('swathy')
as_is = client.make_pass(tenant, User(), ['pos:sell'])
# The one change the Boutique team makes for POS: the audience. Everything else is their code as it is.
real_encode = client.jwt.encode
client.jwt.encode = lambda claims, *a, **k: real_encode({**claims, 'aud': 'scaleezy-pos'}, *a, **k)
for_pos = client.make_pass(tenant, User(), ['pos:sell'])
manager = client.make_pass(tenant, User(), ['pos:sell', 'pos:manager'])
nobody = client.make_pass(tenant, None, ['pos:sell'])
print(json.dumps({'publicKey': pub, 'kid': 'crmb-test-kid', 'tenant': tenant, 'asIs': as_is, 'forPos': for_pos, 'manager': manager, 'nobody': nobody, 'passSeconds': client.PASS_SECONDS}))
