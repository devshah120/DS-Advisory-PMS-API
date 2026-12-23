import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../common/prisma/prisma.service';
import { Actor } from '../../common/ownership-scope';
import { SavePresetDto } from './dto/universal-import.dto';

/** A mapping is a few dozen short strings. Anything near this is not one. */
const MAX_JSON = 60_000;

/**
 * Saved file mappings. Each belongs to the login that made it, a Super Admin
 * included: a preset is a personal shortcut, not firm data.
 */
@Injectable()
export class ImportPresetsService {
  constructor(private prisma: PrismaService) {}

  list(actor: Actor) {
    return this.prisma.importMappingPreset.findMany({ where: { ownerId: actor.id }, orderBy: { name: 'asc' } });
  }

  /** One preset per layout: saving a layout again replaces its mapping. */
  async save(dto: SavePresetDto, actor: Actor) {
    if (JSON.stringify(dto).length > MAX_JSON) throw new BadRequestException('This mapping is too large to save');
    const { headerFingerprint, ...rest } = dto;
    const data = {
      ...rest,
      name: dto.name.trim(),
      sheetName: dto.sheetName ?? null,
      columnMapJson: dto.columnMapJson as Prisma.InputJsonValue,
      multiFeeColumnsJson: dto.multiFeeColumnsJson as unknown as Prisma.InputJsonValue,
      actionMapJson: dto.actionMapJson as Prisma.InputJsonValue,
      currencyMapJson: dto.currencyMapJson as Prisma.InputJsonValue,
      optionsJson: dto.optionsJson as Prisma.InputJsonValue,
    };
    // Found by hand, not upsert: the unique index may not exist yet (see
    // scripts/create-import-indexes.ts) and two copies would match at random.
    const existing = await this.prisma.importMappingPreset.findFirst({ where: { ownerId: actor.id, headerFingerprint }, select: { id: true } });
    return existing
      ? this.prisma.importMappingPreset.update({ where: { id: existing.id }, data })
      : this.prisma.importMappingPreset.create({ data: { ...data, headerFingerprint, ownerId: actor.id } });
  }

  async rename(id: string, name: string, actor: Actor) {
    await this.own(id, actor);
    return this.prisma.importMappingPreset.update({ where: { id }, data: { name: name.trim() } });
  }

  async remove(id: string, actor: Actor) {
    await this.own(id, actor);
    await this.prisma.importMappingPreset.delete({ where: { id } });
    return { deleted: true };
  }

  private async own(id: string, actor: Actor) {
    const row = await this.prisma.importMappingPreset.findFirst({ where: { id, ownerId: actor.id }, select: { id: true } });
    if (!row) throw new NotFoundException('Preset not found');
  }
}
