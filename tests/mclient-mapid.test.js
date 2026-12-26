const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const WebSocket = require('ws');

const databasePath = path.join(os.tmpdir(), `easyrpg-mclient-mapid-${process.pid}.db`);
process.env.AUTH_DB_PATH = databasePath;

const MClient = require('../client/mclient');
const MData = require('../multplayerdata/mdata');
const { db } = require('../server/database');

test.after(() => {
	db.close();
	for (const suffix of ['', '-shm', '-wal']) {
		fs.rmSync(`${databasePath}${suffix}`, { force: true });
	}
});

function createReceiver(mapId) {
	const sent = [];
	const ws = {
		readyState: WebSocket.OPEN,
		send(buf) {
			sent.push(Buffer.from(buf));
		},
	};
	const request = {
		url: '/?game=yume',
		headers: {},
		socket: { remoteAddress: '127.0.0.1' },
	};
	const server = {
		getGameServer() {
			return { connectClient() {} };
		},
	};
	const client = new MClient(ws, request, server);
	client.map = {
		id: mapId,
		connectClient() {},
		disconnectClient() {},
	};
	return { client, sent };
}

test('mdata packets always carry the sender mapId instead of the receiver mapId', async () => {
	const { client: receiver, sent } = createReceiver(7);
	const sender = {
		connectionId: receiver.connectionId + 1,
		accountId: '101',
		map: { id: 42 },
	};

	receiver.sendMDataPacket(MData.make(sender, 11, Buffer.from('hi'), MData.scope.game));
	receiver.sendMDataPacket(MData.make(sender, 0, Buffer.from('pos'), MData.scope.map));
	receiver.sendMDataPacket(MData.make({ accountId: 0 }, 11, Buffer.from('sys'), MData.scope.responce));

	await new Promise((resolve) => setImmediate(resolve));

	assert.equal(sent.length, 3);
	assert.equal(sent[0].readUInt8(1), MData.scope.game);
	assert.equal(sent[0].readUInt32LE(10), 42);

	assert.equal(sent[1].readUInt8(1), MData.scope.map);
	assert.equal(sent[1].readUInt32LE(10), 42);

	assert.equal(sent[2].readUInt8(1), MData.scope.responce);
	assert.equal(sent[2].readUInt32LE(10), 0);
});
