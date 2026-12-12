const MData = require("../multplayerdata/mdata");
const config = require('../conf/conf');
const LogHelper = require("../loghelper");
const { NpcSyncModule } = require("./modules/npc-sync");

const MAX_DATA_BATCH_BYTES = 1024 * 1024;
const MAX_DATA_BATCH_RECORDS = 0xffff;

class MapServer {
	clients;
	gameserver;
	mdata;
	clientCount;
	id;
	constructor(id, gameserver) {
		this.clients = {};
		this.gameserver = gameserver;
		this.mdata = new MData();
		this.clientCount = 0;
		this.id = id;
		this.npcSync = config.rules.npcSync?.enabled ? new NpcSyncModule(this) : null;
	}

	processPacket(client, data) {
		if(client.isBanned) return;
		const packets = this.parsePacketBatch(data);
		if (!packets) return;

		for (const packet of packets) {
			this.processDataPacket(client, packet);
		}
	}

	processDataPacket(client, packet) {
		if(client.isBanned) return;
		if(packet.slot > config.rules.mdata.maxSlot)
		{
			LogHelper.warn(`Client ${client.connectionId} send data with slot id to lange, max allowed is ${config.rules.mdata.maxSlot} received is ${packet.slot}`);	
		}
		if(packet.data.length > config.rules.mdata.maxSlotDataSize) 
		{
			LogHelper.warn(`Client ${client.connectionId} sent data too large, max allowed is ${config.rules.mdata.maxSlotDataSize} received is ${packet.data.length}`);
			return;
		}
		if(this.npcSync?.isSlotHandledByThisModule(packet.slot)) {
			this.npcSync.processPacket(client, packet.slot, packet.data);
			return;
		}

		if(packet.flags.broadcastForMap && config.rules.mdata.allowedBroadcastScope.map)
			this.broadcastMData(MData.make(client, packet.slot, packet.data, MData.scope.map));

		if(packet.flags.broadcastForGame && config.rules.mdata.allowedBroadcastScope.game)
			this.gameserver.broadcastMData(MData.make(client, packet.slot, packet.data, MData.scope.game));

		if(packet.flags.broadcastForServer && config.rules.mdata.allowedBroadcastScope.server)
			this.gameserver.mainserver.broadcastMData(MData.make(client, packet.slot, packet.data, MData.scope.server));

		if(packet.flags.saveForPlayer && config.rules.mdata.allowedStoreScope.player) {
			client.mdata.set(client, packet.slot, packet.data);
		}
		if(packet.flags.saveForMap && config.rules.mdata.allowedStoreScope.map) {
			this.mdata.set(client, packet.slot, packet.data);
		}
		if(packet.flags.saveForGame && config.rules.mdata.allowedStoreScope.game) {
			this.gameserver.mdata.set(client, packet.slot, packet.data);
		}
		if(packet.flags.saveForServer && config.rules.mdata.allowedStoreScope.server) {
			this.gameserver.mainserver.mdata.set(client, packet.slot, packet.data);
		} 
	}

	broadcastMData(mdataSlots) {
		for(let c in this.clients) {
			this.clients[c].sendMDataPackets(mdataSlots);
		}
	}

	parsePacketBatch(data) {
		const flagsMap = {
			broadcastForMap: 0,//1
			broadcastForGame: 1,//2
			broadcastForServer: 2,//4
			saveForPlayer: 3,//8
			saveForMap: 4,//16
			saveForGame: 5,//32
			saveForServer: 6//64
		}

		if (!Buffer.isBuffer(data) || data.length === 0 || data.length >= MAX_DATA_BATCH_BYTES) {
			LogHelper.warn("Rejected empty, invalid, or oversized client data batch");
			return null;
		}

		const packets = [];
		let offset = 0;
		while (offset < data.length) {
			if (data.length - offset < 4) {
				LogHelper.warn("Rejected truncated client data batch group header");
				return null;
			}

			const flagsByte = data.readUInt8(offset);
			const slot = data.readUInt16LE(offset + 1);
			const count = data.readUInt8(offset + 3);
			offset += 4;
			if (count === 0) {
				LogHelper.warn("Rejected empty client data batch group");
				return null;
			}

			const flags = {};
			for (const flag in flagsMap) {
				flags[flag] = flagsByte & (1 << flagsMap[flag]);
			}

			for (let i = 0; i < count; i++) {
				if (data.length - offset < 2) {
					LogHelper.warn("Rejected truncated client data batch payload length");
					return null;
				}
				const payloadLength = data.readUInt16LE(offset);
				offset += 2;
				if (payloadLength > data.length - offset) {
					LogHelper.warn("Rejected truncated client data batch payload");
					return null;
				}
				if (packets.length >= MAX_DATA_BATCH_RECORDS) {
					LogHelper.warn("Rejected client data batch with too many records");
					return null;
				}
				packets.push({
					flags,
					slot,
					data: data.subarray(offset, offset + payloadLength)
				});
				offset += payloadLength;
			}
		}
		return packets;
	}

	connectClient(client) {
		const joiningIsBanned = client.isBanned;
		for(let c in this.clients) {
			const other = this.clients[c];
			if(other.isBanned) continue;
			client.sendInMapPacket(other);
		}
		this.clients[client.connectionId] = client;
		for(let c in this.clients) {
			const other = this.clients[c];
			if(other == client) continue;
			if(!joiningIsBanned) {
				other.sendConnectPacket(client);
				other.sendMDataPackets(client.mdata.getFull());
			}
			client.sendMDataPackets(other.mdata.getFull());
			client.sendMDataPackets(this.mdata.getFull());
		}
		this.clientCount++;
		this.npcSync?.clientJoined(client);
	}

	disconnectClient(client) {
		delete this.clients[client.connectionId];
		if(!client.isBanned) {
			for(let c in this.clients) {
				this.clients[c].sendDisconnectPacket(client);
			}
		}
		this.clientCount--;
		this.npcSync?.clientLeft(client);
		if(this.clientCount === 0) {
			this.gameserver.removeEmptyMap(this);
		}
	}

	// A client banned while already in the map stays in `clients` so it keeps
	// receiving packets from the other players; only its visibility to them
	// is removed (disconnect announcement + NPC state), mirroring a client
	// that connected while already banned.
	clientBanned(client) {
		for(let c in this.clients) {
			const other = this.clients[c];
			if(other == client) continue;
			other.sendDisconnectPacket(client);
		}
		this.npcSync?.clientLeft(client);
	}

	// Reverse of clientBanned: announce the client to the other players
	// again and restore its NPC sync membership. The client itself needs no
	// catch-up packets: it received everyone else's packets while banned.
	clientUnbanned(client) {
		for(let c in this.clients) {
			const other = this.clients[c];
			if(other == client) continue;
			other.sendConnectPacket(client);
			other.sendMDataPackets(client.mdata.getFull());
		}
		this.npcSync?.clientJoined(client);
	}
}

module.exports = MapServer;