import { Injectable } from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";
import { CryptoService } from "../crypto/crypto.service";
import { DatabasesService } from "../databases/databases.service";
import { configReplicaSet, standaloneConfig } from "../backups/mongo-move";

/**
 * The copy of a MongoDB replica-set member starts from the source's config file. A `replication:` block in it would make the copy a
 * member of a set that was never initiated, which refuses every write (the restore included): the block is taken out of the COPY's
 * config so it is the standalone the move promised (row 19). The source's own config is never touched. Returns whether it changed one.
 */
@Injectable()
export class OtherDbCopyService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: CryptoService,
    private readonly databases: DatabasesService,
  ) {}

  async standaloneCopy(actorId: string, copyId: string): Promise<boolean> {
    const row = await this.prisma.database.findUnique({ where: { id: copyId }, select: { engine: true, configFileEnc: true } });
    if (!row || row.engine !== "MONGO" || !row.configFileEnc) return false;
    const text = this.crypto.decrypt(row.configFileEnc);
    if (!configReplicaSet(text)) return false;
    const { text: stripped, changed } = standaloneConfig(text);
    if (!changed) return false;
    await this.databases.setConfigFile(actorId, copyId, stripped);
    return true;
  }
}
