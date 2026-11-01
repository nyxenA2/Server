'use strict';
// Per-IP rate limiters per route class.
const rateLimit = require('express-rate-limit').default; // .default: same function, and what its CJS types export

const globalLimiter = rateLimit({ windowMs: 15*60*1000, max: 1000, message: { error: 'Too many requests' } });
const authLimiter   = rateLimit({ windowMs: 10*60*1000, max: 20,   message: { error: 'Too many login attempts' } });

// Launcher polls the Discord login every ~2 s for up to 5 min.
const discordPollLimiter = rateLimit({ windowMs: 60*1000, max: 60, message: { error: 'Too many attempts, try later' } });

const codeLimiter   = rateLimit({ windowMs: 15*60*1000, max: 8,    message: { error: 'Too many attempts, try later' } });

const profileLimiter = rateLimit({ windowMs: 10*60*1000, max: 30,  message: { error: 'Слишком много изменений профиля, попробуй позже' } });

const adminLimiter  = rateLimit({ windowMs: 15*60*1000, max: 60,   message: { error: 'Too many admin requests' } });

// Bot traffic shares one IP: own limiter, still secret-guarded.
const discordBotLimiter = rateLimit({ windowMs: 15*60*1000, max: 1500, message: { error: 'Too many bot requests' } });

const botAdminLimiter = rateLimit({ windowMs: 15*60*1000, max: 1500, message: { error: 'Too many admin requests' } });

const downloadTokenLimiter = rateLimit({ windowMs: 60*1000, max: 30, message: { error: 'Too many token requests' } });

// Search is cheap; adding a game is several Steam calls.
const gameLookupLimiter = rateLimit({ windowMs: 60*1000, max: 20, message: { error: 'Too many searches, try later' } });
const gameRequestLimiter = rateLimit({ windowMs: 60*60*1000, max: 15, message: { error: 'Too many game requests, try later' } });

module.exports = { globalLimiter, authLimiter, discordPollLimiter, codeLimiter, profileLimiter, adminLimiter, discordBotLimiter, botAdminLimiter, downloadTokenLimiter, gameLookupLimiter, gameRequestLimiter };
