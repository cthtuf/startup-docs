// Imported FIRST by every offline test: the tests check the template defaults, so a fork's config.local.json
// (its org, markers, prefixes) must not leak into them. ESM evaluates imports in order, so this runs before
// config.mjs reads the environment.
process.env.BOT_CONFIG_LOCAL = 'none';

// Digest tests pin a non-UTC zone so day boundaries are exercised (production default is UTC, see digest-core.mjs).
process.env.DIGEST_TZ ??= 'Europe/Moscow';
