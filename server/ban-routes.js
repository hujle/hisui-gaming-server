const express = require('express');
const {
    getAccountById,
    getAccountByUsername,
    banAccount,
    unbanAccount,
    banIp,
    unbanIp,
    listBannedAccounts,
    listBannedIps
} = require('./database');
const { requireAuth } = require('./auth-routes');

function requireModerator(req, res, next) {
    if (!req.auth || (req.auth.role ?? 0) < 1) {
        return res.status(403).json({ error: 'Moderator or admin role required' });
    }
    next();
}

function parseConnectionId(value) {
    if (typeof value === 'number' && Number.isInteger(value)) {
        return value;
    }
    if (typeof value === 'string' && value.startsWith('conn-')) {
        const parsed = Number(value.slice(5));
        return Number.isInteger(parsed) ? parsed : null;
    }
    return null;
}

/**
 * Build the moderation / ban router.
 *
 * @param {import('./mainserver')} mainserver
 */
function createBanRouter(mainserver) {
    const router = express.Router();

    router.get('/bans', requireAuth, requireModerator, (req, res) => {
        res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
        res.set('Pragma', 'no-cache');
        res.set('Expires', '0');
        res.json({
            accounts: listBannedAccounts(),
            ips: listBannedIps()
        });
    });

    router.post('/bans/account', requireAuth, requireModerator, (req, res) => {
        const { accountId, connectionId, username, game, reason, expiresAt, banIp: banIpOption } = req.body || {};
        const shouldBanIp = banIpOption === true || banIpOption === 'true';

        let normalizedExpiresAt = null;
        if (expiresAt !== undefined && expiresAt !== null && expiresAt !== '') {
            const parsed = Number(expiresAt);
            if (!Number.isFinite(parsed)) {
                return res.status(400).json({ error: 'Invalid expiresAt timestamp' });
            }
            normalizedExpiresAt = parsed;
        }

        const normalizedReason = typeof reason === 'string' && reason.trim() ? reason.trim() : null;
        const bannedBy = req.auth.username || String(req.auth.accountId);

        let targetAccount = null;
        let targetClient = null;

        const connId = parseConnectionId(connectionId) ?? parseConnectionId(accountId);
        if (connId !== null) {
            targetClient = mainserver.findClientByConnectionId?.(connId) ?? null;
            if (targetClient?.accountId) {
                targetAccount = getAccountById(targetClient.accountId);
            }
        } else if (accountId !== undefined && accountId !== null && String(accountId).trim() !== '') {
            targetAccount = getAccountById(String(accountId).trim());
        } else if (typeof username === 'string' && username.trim()) {
            const name = username.trim();
            targetAccount = getAccountByUsername(name);
            if (!targetAccount) {
                targetClient = mainserver.findClientByUsername?.(name, typeof game === 'string' ? game : null) ?? null;
                if (targetClient?.accountId) {
                    targetAccount = getAccountById(targetClient.accountId);
                }
            }
        } else {
            return res.status(400).json({ error: 'accountId, connectionId, or username required' });
        }

        if (targetAccount) {
            if (String(targetAccount.id) === String(req.auth.accountId)) {
                return res.status(400).json({ error: 'Cannot ban yourself' });
            }
            if ((targetAccount.role ?? 0) >= (req.auth.role ?? 0)) {
                return res.status(403).json({ error: 'Insufficient role to ban this user' });
            }
            if (shouldBanIp) {
                if (!targetClient) {
                    targetClient = mainserver.findClientByAccountId?.(targetAccount.id) ?? null;
                }
                if (!targetClient) {
                    const lookupName = targetAccount.username || (typeof username === 'string' && username.trim() ? username.trim() : null);
                    if (lookupName) {
                        targetClient = mainserver.findClientByUsername?.(lookupName, typeof game === 'string' ? game : null) ?? null;
                    }
                }
                if (!targetClient?.ip) {
                    return res.status(400).json({ error: 'Cannot ban IP address: player is not online' });
                }
                const moderatorClient = mainserver.findClientByAccountId?.(req.auth.accountId) ?? null;
                if (moderatorClient?.ip && moderatorClient.ip === targetClient.ip) {
                    return res.status(400).json({ error: 'Cannot ban your own IP address' });
                }
            }
            const ban = banAccount(targetAccount.id, normalizedReason, bannedBy, normalizedExpiresAt);
            mainserver.setAccountBanned?.(targetAccount.id, true);
            let ipBan = null;
            if (shouldBanIp) {
                ipBan = banIp(targetClient.ip, normalizedReason, bannedBy, normalizedExpiresAt);
                mainserver.setIpBanned?.(targetClient.ip, true);
            }
            return res.json({ success: true, type: 'account', ban, ipBan });
        }

        if (targetClient) {
            if (shouldBanIp && !targetClient.ip) {
                return res.status(400).json({ error: 'Cannot ban IP address: player is not online' });
            }
            let ban = null;
            if (targetClient.ip) {
                ban = banIp(targetClient.ip, normalizedReason, bannedBy, normalizedExpiresAt);
            }
            targetClient.setBanned(true);
            return res.json({
                success: true,
                type: 'connection',
                connectionId: targetClient.connectionId,
                ban
            });
        }

        return res.status(404).json({ error: 'Account or player not found' });
    });

    router.post('/bans/unban', requireAuth, requireModerator, (req, res) => {
        const { accountId, ip } = req.body || {};
        if (accountId !== undefined && accountId !== null && String(accountId).trim() !== '') {
            const id = String(accountId).trim();
            const removed = unbanAccount(id);
            if (removed) {
                mainserver.setAccountBanned?.(id, false);
            }
            return res.json({ success: removed });
        }
        if (typeof ip === 'string' && ip.trim()) {
            const normalizedIp = ip.trim();
            const removed = unbanIp(normalizedIp);
            if (removed) {
                mainserver.setIpBanned?.(normalizedIp, false);
            }
            return res.json({ success: removed });
        }
        return res.status(400).json({ error: 'accountId or ip required' });
    });

    return router;
}

module.exports = createBanRouter;
module.exports.requireModerator = requireModerator;
