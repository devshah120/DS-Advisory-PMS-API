import { Body, Controller, Get, Param, Patch, Post, Put, Query, Req, Res, UseGuards } from '@nestjs/common';
import { Response } from 'express';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { Actor } from '../common/ownership-scope';
import { RequirePermission } from '../common/auth/permissions';
import { PackSelection, ReviewPackService } from './review-pack.service';
import { ReviewPackPdfService } from './review-pack-pdf.service';
import { MacroEdit } from './macro/macro.types';

type AuthedRequest = { user: Actor };

/** Macro sections are checked by parseMacroEdit; the type only says what is expected. */
interface GenerateBody extends PackSelection {
  regenerate?: boolean;
  macro?: MacroEdit;
}

interface EditBody {
  portfolioCommentary?: string;
  macroCommentary?: string;
  positioningCommentary?: string;
  macro?: MacroEdit;
}

/**
 * Routes for the Automated Client Review Pack — spec §66-67. Every route
 * requires auth; ownership is enforced INSIDE ReviewPackService/ReviewPackAnalysisService
 * via the shared common/ownership-scope.ts helpers, the same 404-not-403 rule
 * every other client/family-scoped route in this codebase follows.
 */
@Controller('review-packs')
@UseGuards(JwtAuthGuard)
export class ReviewPackController {
  constructor(
    private reviewPack: ReviewPackService,
    private pdf: ReviewPackPdfService,
  ) {}

  @Post('generate')
  async generate(@Body() body: GenerateBody, @Req() req: AuthedRequest) {
    return this.reviewPack.generate(
      body.subjectType,
      body.subjectId,
      body.periodCode,
      req.user,
      body.regenerate ?? false,
      { from: body.from, to: body.to },
      body.macro,
    );
  }

  /**
   * The Market & Macro section for a period: a saved note, else a draft. For
   * the people who write packs, since it carries unpublished text and headlines.
   */
  @Get('macro')
  @RequirePermission('book.write')
  async getMacro(@Query() query: PackSelection, @Req() req: AuthedRequest) {
    return this.reviewPack.macroPreview(query, req.user);
  }

  /** Saves the section for every pack of the period in the same manager's book. */
  @Put('macro')
  @RequirePermission('book.write')
  async saveMacro(@Body() body: PackSelection & MacroEdit, @Req() req: AuthedRequest) {
    return this.reviewPack.saveMacro(body, body, req.user);
  }

  @Get(':id')
  async getOne(@Param('id') id: string, @Req() req: AuthedRequest) {
    return this.reviewPack.get(id, req.user);
  }

  @Patch(':id/commentary')
  async editCommentary(@Param('id') id: string, @Body() body: EditBody, @Req() req: AuthedRequest) {
    return this.reviewPack.editCommentary(id, req.user, body);
  }

  /** Signing a pack off for the client is the Advisor's call, not the RM's. */
  @Post(':id/approve')
  @RequirePermission('approvals')
  async approve(@Param('id') id: string, @Req() req: AuthedRequest) {
    return this.reviewPack.approve(id, req.user);
  }

  @Post(':id/regenerate')
  async regenerate(@Param('id') id: string, @Body() body: { macro?: MacroEdit }, @Req() req: AuthedRequest) {
    return this.reviewPack.regenerate(id, req.user, body?.macro);
  }

  @Get(':id/pdf')
  async downloadPdf(@Param('id') id: string, @Req() req: AuthedRequest, @Res() res: Response) {
    const pack = await this.reviewPack.get(id, req.user);
    const buffer = await this.pdf.build(pack);

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="review-pack-${pack.id}.pdf"`);
    res.send(buffer);
  }
}
