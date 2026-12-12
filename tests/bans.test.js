const test = require('node:test');
const assert = require('node:assert/strict');
const MapServer = require('../server/mapserver');
const GameServer = require('../server/gameserver');
const {
	db,
	isAccountBanned,
	isIpBanned,
	banAccount,
	unbanAccount,
	banIp,
	unbanIp,
	listBannedAccounts,
	listBannedIps,
	createGuestAccount,
	createSession,
	now
} = require('../server/database');

function purgeAccount(accountId) {
	const id = accountId.toString();
	db.prepare('DELETE FROM sessions WHERE account_id = ?').run(id);
	db.prepare('DELETE FROM account_data WHERE account_id = ?').run(id);
	db.prepare('DELETE FROM accounts WHERE id = ?').run(id);
}

function makeClient(connectionId, banned = false) {
	const out = [];
	return {
		connectionId,
		accountId: String(connectionId),
		isBanned: banned,
		mdata: { getFull: () => [], set: () => {} },
		sendConnectPacket: (c) => out.push(['connect', c.connectionId]),
		sendInMapPacket: (c) => out.push(['inmap', c.connectionId]),
		sendDisconnectPacket: (c) => out.push(['disconnect', c.connectionId]),
		sendMDataPackets: (slots) => out.push(['mdata', slots]),
		sent: () => out,
		clear: () => { out.length = 0; }
	};
}

test('database: account ban and unban', () => {
	const { accountId } = createGuestAccount();
	try {
		assert.equal(isAccountBanned(accountId), false);
		assert.equal(unbanAccount(accountId), false);

		banAccount(accountId, 'rule breaking', 'moderator');
		assert.equal(isAccountBanned(accountId), true);

		// re-banning upserts the row
		banAccount(accountId, 'spam', 'admin');
		assert.equal(isAccountBanned(accountId), true);

		const listed = listBannedAccounts();
		assert.equal(listed.some((row) => row.accountId === accountId), true);
		const row = listed.find((row) => row.accountId === accountId);
		assert.equal(row.reason, 'spam');

		assert.equal(unbanAccount(accountId), true);
		assert.equal(isAccountBanned(accountId), false);
		assert.equal(listBannedAccounts().some((row) => row.accountId === accountId), false);
		assert.equal(unbanAccount(accountId), false);
	} finally {
		db.prepare('DELETE FROM banned_users WHERE account_id = ?').run(accountId.toString());
		purgeAccount(accountId);
	}
});

test('database: expired account ban is not enforced', () => {
	const { accountId } = createGuestAccount();
	try {
		db.prepare(`
			INSERT INTO banned_users (account_id, reason, banned_by, banned_at, expires_at)
			VALUES (?, ?, ?, ?, ?)
		`).run(accountId.toString(), 'temporary', 'admin', now() - 10000, now() - 1000);
		assert.equal(isAccountBanned(accountId), false);
	} finally {
		db.prepare('DELETE FROM banned_users WHERE account_id = ?').run(accountId.toString());
		purgeAccount(accountId);
	}
});

test('database: ip ban and unban', () => {
	try {
		assert.equal(isIpBanned('203.0.113.10'), false);
		assert.equal(unbanIp('203.0.113.10'), false);

		banIp('203.0.113.10', 'attack', 'admin');
		assert.equal(isIpBanned('203.0.113.10'), true);
		assert.equal(listBannedIps().some((row) => row.ip === '203.0.113.10'), true);

		assert.equal(unbanIp('203.0.113.10'), true);
		assert.equal(isIpBanned('203.0.113.10'), false);
		assert.equal(listBannedIps().some((row) => row.ip === '203.0.113.10'), false);
	} finally {
		db.prepare('DELETE FROM banned_ips WHERE ip = ?').run('203.0.113.10');
	}
});

test('database: expired ip ban is not enforced', () => {
	try {
		db.prepare(`
			INSERT INTO banned_ips (ip, reason, banned_by, banned_at, expires_at)
			VALUES (?, ?, ?, ?, ?)
		`).run('198.51.100.23', 'temporary', 'admin', now() - 10000, now() - 1000);
		assert.equal(isIpBanned('198.51.100.23'), false);
	} finally {
		db.prepare('DELETE FROM banned_ips WHERE ip = ?').run('198.51.100.23');
	}
});

test('map: banned joining client is not announced to others', () => {
	const gameserver = new GameServer('test', null);
	const map = gameserver.getMap(1);
	const normal = makeClient(1);
	const banned = makeClient(2, true);

	map.connectClient(normal);
	normal.clear();
	map.connectClient(banned);

	const normalTraffic = normal.sent();
	assert.ok(!normalTraffic.some((m) => m[0] === 'connect' || m[0] === 'inmap'),
		'normal client must not receive connect/inmap about banned client');

	const bannedTraffic = banned.sent();
	assert.ok(bannedTraffic.some((m) => m[0] === 'inmap' && m[1] === 1),
		'banned client must receive inmap about normal client');
});

test('map: disconnect of banned client is not announced', () => {
	const gameserver = new GameServer('test', null);
	const map = gameserver.getMap(2);
	const normal = makeClient(1);
	const banned = makeClient(2, true);

	map.connectClient(normal);
	map.connectClient(banned);
	normal.clear();

	map.disconnectClient(banned);
	assert.equal(normal.sent().length, 0,
		'normal client must not receive disconnect about banned client');
});

test('map: packets from a banned client are ignored and not broadcast', () => {
	const gameserver = new GameServer('test', null);
	const map = gameserver.getMap(3);
	const normal = makeClient(1);
	const banned = makeClient(2, true);

	map.connectClient(normal);
	map.connectClient(banned);
	normal.clear();
	banned.clear();

	map.processDataPacket(banned, {
		flags: { broadcastForMap: 1 },
		slot: 9,
		data: Buffer.from([42])
	});
	assert.equal(normal.sent().length, 0, 'normal client must not receive data from banned client');
	assert.equal(banned.sent().length, 0, 'banned client must not receive its own echoed data');

	// a normal client's data still reaches everyone, including the banned client
	normal.clear();
	banned.clear();
	map.processDataPacket(normal, {
		flags: { broadcastForMap: 1 },
		slot: 9,
		data: Buffer.from([7])
	});
	assert.ok(banned.sent().some((m) => m[0] === 'mdata'),
		'banned client must still receive packets from other players');
});

test('map: banned client receives connect/disconnect of later joiners and leavers', () => {
	const gameserver = new GameServer('test', null);
	const map = gameserver.getMap(4);
	const normal = makeClient(1);
	const banned = makeClient(2, true);

	map.connectClient(normal);
	map.connectClient(banned);
	normal.clear();
	banned.clear();

	const lateJoiner = makeClient(3);
	map.connectClient(lateJoiner);

	assert.ok(banned.sent().some((m) => m[0] === 'connect' && m[1] === 3),
		'banned client must receive connect about a player joining after it');
	assert.ok(!lateJoiner.sent().some((m) => (m[0] === 'connect' || m[0] === 'inmap') && m[1] === 2),
		'late joiner must not be told about the banned client');

	banned.clear();
	map.disconnectClient(lateJoiner);
	assert.ok(banned.sent().some((m) => m[0] === 'disconnect' && m[1] === 3),
		'banned client must receive disconnect about a player leaving');
});

test('client: client banned mid-session keeps receiving packets from other players', async () => {
	const MClient = require('../client/mclient');
	const WebSocket = require('ws');

	const gameserver = new GameServer('test', null);
	const fakeMainServer = { getGameServer: () => gameserver };
	const sent = [];
	const ws = {
		readyState: WebSocket.OPEN,
		send: (data) => sent.push(Buffer.from(data))
	};
	const request = {
		headers: {},
		socket: { remoteAddress: '127.0.0.1' },
		url: 'http://localhost/?game=test'
	};

	const client = new MClient(ws, request, fakeMainServer);
	const map = gameserver.getMap(5);
	client.map = map;

	const normal = makeClient(9001);
	map.connectClient(normal);
	normal.clear();
	sent.length = 0;

	client.setBanned(true);
	assert.equal(client.isBanned, true);
	assert.equal(map.clients[client.connectionId], client,
		'banned client must stay subscribed to its map as a receiver');
	assert.equal(map.clientCount, 2, 'banning must not drop the client from the map count');
	assert.ok(normal.sent().some((m) => m[0] === 'disconnect' && m[1] === client.connectionId),
		'other players must be told the banned client left');

	// packets from other players still reach the banned client
	normal.clear();
	sent.length = 0;
	map.processDataPacket(normal, {
		flags: { broadcastForMap: 1 },
		slot: 9,
		data: Buffer.from([7])
	});
	await new Promise((resolve) => setImmediate(resolve));
	assert.ok(sent.some((data) => data[0] === 3),
		'banned client must receive mdata packets from other players');

	// but nothing the banned client sends is broadcast
	normal.clear();
	map.processDataPacket(client, {
		flags: { broadcastForMap: 1 },
		slot: 9,
		data: Buffer.from([42])
	});
	assert.equal(normal.sent().length, 0, 'normal client must not receive data from banned client');

	// unbanning announces the client again and must not duplicate the leave
	client.setBanned(false);
	assert.ok(normal.sent().some((m) => m[0] === 'connect' && m[1] === client.connectionId),
		'other players must be told the client is back after unban');
	assert.equal(map.clients[client.connectionId], client);
	assert.equal(map.clientCount, 2, 'unbanning must not change the map count');
});

test('mainserver: banned client can join a map but its data packets are dropped', () => {
	const MainServer = require('../server/mainserver');
	const server = Object.create(MainServer.prototype);

	let processed = 0;
	const client = {
		isBanned: true,
		map: null,
		game: {
			getMap: (id) => ({ id, processPacket: () => { processed++; } })
		}
	};

	// type 0: map join packet for map 7 - must be accepted while banned so
	// the client is in the map and receives other players' packets
	server.onMessage(client, { data: Buffer.from([0, 7, 0]) });
	assert.equal(client.map && client.map.id, 7,
		'banned client must be able to join a map');

	// type 1: data packet - must be dropped while banned
	server.onMessage(client, { data: Buffer.from([1, 99]) });
	assert.equal(processed, 0, 'data packets from a banned client must be dropped');

	client.isBanned = false;
	server.onMessage(client, { data: Buffer.from([1, 99]) });
	assert.equal(processed, 1, 'data packets must be accepted again after unban');
});

test('ban routes: enforce roles, ban by accountId or username, and unban', async () => {
	const express = require('express');
	const http = require('http');
	const {
		createRegisteredAccount,
		createAccountWithRole,
		createSession,
		deleteSessionsForAccount
	} = require('../server/database');
	const createBanRouter = require('../server/ban-routes');

	const suffix = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
	const regular = createRegisteredAccount(`reg_${suffix}`, 'password123');
	const mod = createAccountWithRole(`mod_${suffix}`, 'password123', 1);
	const admin = createAccountWithRole(`adm_${suffix}`, 'password123', 2);

	const regSession = createSession(regular.accountId);
	const modSession = createSession(mod.accountId);
	const adminSession = createSession(admin.accountId);

	let bannedAccountId = null;
	const fakeMainServer = {
		findClientByConnectionId: () => null,
		findClientByUsername: () => null,
		setAccountBanned: (id, flag) => { if (flag) bannedAccountId = String(id); },
		setIpBanned: () => {}
	};

	const app = express();
	app.use(express.json());
	app.use('/api', createBanRouter(fakeMainServer));

	const server = http.createServer(app);
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
	const { port } = server.address();
	const baseUrl = `http://127.0.0.1:${port}`;

	const callApi = async (path, method, token, body) => {
		const res = await fetch(`${baseUrl}${path}`, {
			method,
			headers: {
				'Content-Type': 'application/json',
				...(token ? { Authorization: `Bearer ${token}` } : {})
			},
			body: body ? JSON.stringify(body) : undefined
		});
		return { status: res.status, data: await res.json() };
	};

	try {
		// Unauthenticated -> 401
		const unauth = await callApi('/api/bans', 'GET');
		assert.equal(unauth.status, 401);

		// Regular user -> 403
		const regBan = await callApi('/api/bans/account', 'POST', regSession.token, {
			accountId: regular.accountId
		});
		assert.equal(regBan.status, 403);

		// Moderator cannot ban admin -> 403
		const modBanAdmin = await callApi('/api/bans/account', 'POST', modSession.token, {
			accountId: admin.accountId,
			reason: 'test'
		});
		assert.equal(modBanAdmin.status, 403);

		// Moderator can ban regular user by username -> 200
		const modBanUser = await callApi('/api/bans/account', 'POST', modSession.token, {
			username: regular.username,
			reason: 'griefing'
		});
		assert.equal(modBanUser.status, 200);
		assert.equal(modBanUser.data.success, true);
		assert.equal(bannedAccountId, String(regular.accountId));

		// List bans includes the banned user
		const listRes = await callApi('/api/bans', 'GET', modSession.token);
		assert.equal(listRes.status, 200);
		assert.ok(listRes.data.accounts.some((a) => a.accountId === String(regular.accountId)));

		// Admin can ban moderator -> 200
		const adminBanMod = await callApi('/api/bans/account', 'POST', adminSession.token, {
			accountId: mod.accountId,
			reason: 'abuse'
		});
		assert.equal(adminBanMod.status, 200);

		// Unban both
		const unbanReg = await callApi('/api/bans/unban', 'POST', adminSession.token, {
			accountId: regular.accountId
		});
		assert.equal(unbanReg.status, 200);
		assert.equal(unbanReg.data.success, true);

		const unbanMod = await callApi('/api/bans/unban', 'POST', adminSession.token, {
			accountId: mod.accountId
		});
		assert.equal(unbanMod.status, 200);
		assert.equal(unbanMod.data.success, true);
	} finally {
		server.close();
		deleteSessionsForAccount(regular.accountId);
		deleteSessionsForAccount(mod.accountId);
		deleteSessionsForAccount(admin.accountId);
		db.prepare('DELETE FROM banned_users WHERE account_id IN (?, ?, ?)').run(
			String(regular.accountId),
			String(mod.accountId),
			String(admin.accountId)
		);
		db.prepare('DELETE FROM accounts WHERE id IN (?, ?, ?)').run(
			String(regular.accountId),
			String(mod.accountId),
			String(admin.accountId)
		);
	}
});
