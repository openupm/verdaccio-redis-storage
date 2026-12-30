import { randomBytes } from 'crypto';

import Redis from 'ioredis';
import { getInternalError, getServiceUnavailable } from '@verdaccio/commons-api';

import { PACKAGE_JSON_FILE, REDIS_KEY } from './utils';

// Frees the lock of a process that died during an update
const LOCK_TTL_MS = 30000;
// Longer than the TTL, to outlive the lock of such a process
const LOCK_WAIT_MS = 40000;

const UNLOCK_SCRIPT = `
if redis.call("get", KEYS[1]) ~= ARGV[1] then return 0 end
return redis.call("del", KEYS[1])`;

// Checks the lock and writes in one step. An empty token means that nobody may hold the lock.
const SAVE_SCRIPT = `
if (redis.call("get", KEYS[1]) or "") ~= ARGV[1] then return 0 end
redis.call("hset", KEYS[2], ARGV[2], ARGV[3])
return 1`;

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Wait for the lock of a package and take it
 * @param redisClient
 * @param pkgName
 * @returns the token that owns the lock
 */
export async function lockPackage(redisClient: Redis, pkgName: string): Promise<string> {
  const token = randomBytes(16).toString('hex');
  const deadline = Date.now() + LOCK_WAIT_MS;
  while ((await redisClient.set(REDIS_KEY.lock + pkgName, token, 'PX', LOCK_TTL_MS, 'NX')) === null) {
    if (Date.now() > deadline) {
      throw getServiceUnavailable(`package ${pkgName} is locked by another update`);
    }
    await sleep(10 + Math.random() * 40);
  }
  return token;
}

/**
 * Release the lock of a package, only if the token still owns it
 * @param redisClient
 * @param pkgName
 * @param token
 */
export async function unlockPackage(redisClient: Redis, pkgName: string, token: string): Promise<void> {
  const released = await redisClient.eval(UNLOCK_SCRIPT, 1, REDIS_KEY.lock + pkgName, token);
  if (!released) {
    throw getInternalError(`the lock on package ${pkgName} expired during the update`);
  }
}

/**
 * Save package.json if the token owns the lock or, without a token, if the package is not locked
 * @param redisClient
 * @param pkgName
 * @param data
 * @param token
 */
export async function savePackageIfAllowed(
  redisClient: Redis,
  pkgName: string,
  data: string,
  token = ''
): Promise<void> {
  const saved = await redisClient.eval(
    SAVE_SCRIPT,
    2,
    REDIS_KEY.lock + pkgName,
    REDIS_KEY.package + pkgName,
    token,
    PACKAGE_JSON_FILE,
    data
  );
  if (!saved) {
    throw getServiceUnavailable(`package ${pkgName} was not saved: its lock expired or belongs to another update`);
  }
}
