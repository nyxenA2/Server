'use strict';
// Rate limiters, one per class of route (all per client IP).
const rateLimit = require('express-rate-limit');

const globalLimiter = rateLimit({ windowMs: 15*60*1000, max: 1000, message: { error: 'Too many requests' } });
const authLimiter   = rateLimit({ windowMs: 10*60*1000, max: 20,   message: { error: 'Too many login attempts' } });

const codeLimiter   = rateLimit({ windowMs: 15*60*1000, max: 8,    message: { error: 'Too many attempts, try later' } });

const profileLimiter = rateLimit({ windowMs: 10*60*1000, max: 30,  message: { error: 'Слишком много изменений профиля, попробуй позже' } });

const adminLimiter  = rateLimit({ windowMs: 15*60*1000, max: 60,   message: { error: 'Too many admin requests' } });

// All Discord-bot traffic (AI tickets, user panel, /lookup) comes from one IP,
// so it can't share adminLimiter's 60/15min. Still secret-guarded per route.
const discordBotLimiter = rateLimit({ windowMs: 15*60*1000, max: 1500, message: { error: 'Too many bot requests' } });

const botAdminLimiter = rateLimit({ windowMs: 15*60*1000, max: 300, message: { error: 'Too many admin requests' } });

const downloadTokenLimiter = rateLimit({ windowMs: 60*1000, max: 30, message: { error: 'Too many token requests' } });

module.exports = { globalLimiter, authLimiter, codeLimiter, profileLimiter, adminLimiter, discordBotLimiter, botAdminLimiter, downloadTokenLimiter };
