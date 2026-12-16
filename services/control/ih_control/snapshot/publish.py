"""Redis compare-and-swap for the encrypted snapshot blob."""

LUA_CAS = """
local cur = tonumber(redis.call('GET', KEYS[2]) or '0')
local new = tonumber(ARGV[1])
if new > cur then
  redis.call('SET', KEYS[1], ARGV[2])
  redis.call('SET', KEYS[2], ARGV[1])
  redis.call('PUBLISH', 'ih:snapshot:notify', ARGV[1])
  return 1
end
return 0
"""

KEY_CURRENT = "ih:snapshot:current"
KEY_REVISION = "ih:snapshot:revision"


def publish_cas(client, revision: int, blob: bytes) -> int:
    result = client.eval(LUA_CAS, 2, KEY_CURRENT, KEY_REVISION, str(revision), blob)
    return int(result)
