/* ================================================================
   NES ROOM — mappers.js

   Adds cartridge types that jsnes doesn't support (multicarts, mostly).
   jsnes keeps its mapper classes private, so we load a blank ROM to get hold
   of its base mapper and ROM classes, then extend them.

   Any state a mapper keeps MUST be in toJSON/fromJSON, or players will desync
   after a snapshot. Bank contents and mirroring are already part of the snapshot.
================================================================ */
(function (root) {
  const jsnes = root.jsnes || require('./jsnes.min.js');

  const blank = new Uint8Array(16 + 16384 + 8192);
  blank.set([0x4E, 0x45, 0x53, 0x1A, 1, 1]);
  const probe = new jsnes.NES({});
  probe.loadROM(blank);
  const BaseMapper = probe.mmap.constructor;
  const Rom = probe.rom.constructor;

  /** Boards where the *address* written to $8000-$FFFF selects the banks. */
  class AddressLatchMapper extends BaseMapper {
    constructor(nes) { super(nes); this.latch = 0; }
    write(addr, value) {
      if (addr < 0x8000) { super.write(addr, value); return; }
      if (addr === this.latch) return;
      this.latch = addr;
      this.applyLatch(addr);
    }
    loadROM() {
      this.applyLatch(0x8000);
      this.nes.cpu.requestIrq(this.nes.cpu.IRQ_RESET);
    }
    setPrg(low, high) { this.loadRomBank(low, 0x8000); this.loadRomBank(high, 0xC000); }
    setMirroring(horizontal) {
      const rom = this.nes.rom;
      this.nes.ppu.setMirroring(horizontal ? rom.HORIZONTAL_MIRRORING : rom.VERTICAL_MIRRORING);
    }
    toJSON() { return { ...super.toJSON(), latch: this.latch }; }
    fromJSON(s) { super.fromJSON(s); this.latch = s.latch; }
  }

  /** 1200-in-1 and friends. Address bits: .... ..LP OPPP PPMS */
  class Mapper227 extends AddressLatchMapper {
    applyLatch(a) {
      const bank = (a >> 2 & 0x1F) | (a >> 3 & 0x20);
      const pair = a & 0x01;                       // S: 32 KB game
      if (a & 0x80) this.setPrg(pair ? bank & ~1 : bank, pair ? bank | 1 : bank);
      else this.setPrg(pair ? bank & ~1 : bank, a & 0x200 ? bank | 7 : bank & 0x38);
      this.setMirroring(a & 0x02);
    }
    // The board write-protects graphics RAM once a game has been picked from the menu.
    canWriteChr(addr) { return super.canWriteChr(addr) && !(this.latch & 0x80); }
  }

  /** 115-in-1 and friends. Address bits: .HMO PPPP PPCC CCCC */
  class Mapper255 extends AddressLatchMapper {
    applyLatch(a) {
      const high = a >> 8 & 0x40;
      const prg = (a >> 6 & 0x3F) | high;
      if (a & 0x1000) this.setPrg(prg, prg);
      else this.setPrg(prg & ~1, prg | 1);
      const chr = ((a & 0x3F) | high) * 2;         // jsnes counts CHR in 4 KB pages
      this.loadVromBank(chr, 0x0000);
      this.loadVromBank(chr + 1, 0x1000);
      this.setMirroring(a & 0x2000);
    }
  }

  // Arcade boards used PPU chips with shuffled colours. This is the RP2C04-0001, the most common one;
  // games made for a different chip will run with wrong colours.
  const VS_PALETTE = (
    'fcc4d8 4088fc d82800 5c94fc 008088 004400 000000 e40058 ' +
    'fcfcfc 747474 fc9838 a80010 8c0074 fc9838 402c00 fcfcfc ' +
    '3cbcfc 000000 000000 80d010 9cfcf0 c4d4fc fcbcb0 2038ec ' +
    '000000 58f898 000000 000000 fcfcfc bcbcbc f478fc 24188c ' +
    '000000 a8e4fc 000000 4cdc48 00e8d8 183c5c 000000 000000 ' +
    '000000 7c0800 fcc4fc a40000 8000f0 0000a8 fc7460 000000 ' +
    '000000 009400 bcbcbc 005000 e0fca0 000000 fcd8a8 c84c0c ' +
    '000000 0070ec 004400 000000 e0fca0 fc74b4 887000 000000'
  ).split(' ').map(hex => parseInt(hex, 16)).map(c => (c & 0xFF) << 16 | (c & 0xFF00) | c >> 16);  // jsnes wants BGR

  /**
   * Nintendo VS. System arcade board. Each player has a single start button, plus a coin slot:
   * home START → that start button (P1's starts a 1-player game, P2's a 2-player game), SELECT → coin.
   */
  class MapperVS extends BaseMapper {
    constructor(nes) {
      super(nes);
      this.hint = 'Arcade game: SELECT = insert coin, then START';
      this.chrBank = 0;
      const palette = nes.ppu.palTable;
      for (const table of [palette.curTable, ...palette.emphTable]) VS_PALETTE.forEach((c, i) => { table[i] = c; });
    }
    regWrite(addr, value) {
      super.regWrite(addr, value);
      if (addr === 0x4016) this.setChr(value >> 2 & 1);
    }
    setChr(bank) {
      if (bank === this.chrBank) return;
      this.chrBank = bank;
      this.loadVromBank(bank * 2, 0x0000);
      this.loadVromBank(bank * 2 + 1, 0x1000);
    }
    regLoad(addr) {
      // Upper bits carry the coin slot and DIP switches (all off = factory defaults).
      if (addr === 0x4016) {
        this._syncJoypadOutput();
        const position = this.joy1StrobeState;
        this.joy1Read();   // advances to the next button
        return this.arcadeBit(1, position) | (this.coinDown() ? 0x20 : 0);
      }
      if (addr === 0x4017) {
        this._syncJoypadOutput();
        const position = this.joy2StrobeState;
        this.joy2Read();
        return this.arcadeBit(2, position);
      }
      return super.regLoad(addr);
    }
    /**
     * Buttons are read in order A, B, SELECT, START, directions. Arcade cabinets wire start to the SELECT
     * position, and cross the sticks: port 1 reads player 2's stick and buttons, port 2 reads player 1's.
     */
    arcadeBit(port, position) {
      const pads = this.nes.controllers;
      if (this.joypadOutputBit0) position = 0;
      if (position === 2) return pads[port].state[3] & 1;
      if (position === 3) return 0;
      return position < 8 ? pads[3 - port].state[position] & 1 : 1;
    }
    coinDown() {
      const { 1: p1, 2: p2 } = this.nes.controllers;
      return !!((p1.state[2] | p2.state[2]) & 1);
    }
    toJSON() { return { ...super.toJSON(), chrBank: this.chrBank }; }
    fromJSON(s) { super.fromJSON(s); this.chrBank = s.chrBank; }
  }

  const EXTRA = { 99: MapperVS, 225: Mapper255, 227: Mapper227, 255: Mapper255 };

  const { mapperSupported, createMapper } = Rom.prototype;
  Rom.prototype.mapperSupported = function () {
    return this.mapperType in EXTRA || mapperSupported.call(this);
  };
  Rom.prototype.createMapper = function () {
    const Extra = EXTRA[this.mapperType];
    return Extra ? new Extra(this.nes) : createMapper.call(this);
  };
})(globalThis);
