const MData = require("../../multplayerdata/mdata");
const LogHelper = require("../../loghelper");

const PacketSlot = 11;

class ChatModule {
	constructor(mapServer) {
	}

	isSlotHandledByThisModule(slot) {
		return slot == PacketSlot;
	}

	processPacket(client, slot, data) {
		
	}
}

module.exports = { NpcSyncModule };
