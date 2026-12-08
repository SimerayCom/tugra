import { Injectable, Optional } from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";
import { CryptoService } from "../crypto/crypto.service";
import { DatabasesService } from "../databases/databases.service";
import { configReplicaSet, standaloneConfig } from "../backups/mongo-move";
import { OtherDbPreflightService, versionParts } from "./db-move-preflight-other";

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
    @Optional() private readonly probes?: OtherDbPreflightService,
  ) {}

  /**
   * Before anything is restored: the server that will receive the data, asked what it really is. A source or copy that cannot be read, a version that
   * cannot be established, a copy older than the source (major or minor), a MongoDB whose feature-compatibility version is older than the source's,
   * or one that is not stated, blocks the move. Returns the reason's code, or null when the copy can take the data (or the engine has no such check).
   */
  async checkTargetVersion(sourceId: string, copyId: string): Promise<string | null> {
    if (!this.probes) return null;
    const [s, t] = await Promise.all([this.probes.probeDatabase(sourceId), this.probes.probeDatabase(copyId)]);
    if (!s || !t) return "unreadable";
    if (!["MYSQL", "MARIADB", "MONGO", "REDIS", "KEYDB"].includes(s.engine)) return null;
    if (!s.probe || !t.probe) return "unreadable";
    const sv = versionParts(s.probe.version);
    const tv = versionParts(t.probe.version);
    if (!sv || !tv) return "version_unknown";
    if (tv[0] < sv[0] || (tv[0] === sv[0] && (tv[1] ?? 0) < (sv[1] ?? 0))) return "copy_older";
    if (s.engine === "MONGO") {
      const sf = versionParts(s.probe.fcv);
      const tf = versionParts(t.probe.fcv);
      if (!sf || !tf) return "fcv_unknown";
      if (tf[0] < sf[0] || (tf[0] === sf[0] && (tf[1] ?? 0) < (sf[1] ?? 0))) return "fcv_older";
    }
    return null;
  }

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
