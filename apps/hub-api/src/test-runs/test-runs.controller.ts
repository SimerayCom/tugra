import { Body, Controller, Delete, Get, HttpCode, Param, Post, Put, Query, UseGuards } from "@nestjs/common";
import { ApiCookieAuth, ApiQuery, ApiSecurity, ApiTags } from "@nestjs/swagger";
import { z } from "zod";
import { ApiAuthGuard } from "../api-tokens/api-auth.guard";
import { RequireScopes } from "../api-tokens/require-scopes.decorator";
import { ScopesGuard } from "../api-tokens/scopes.guard";
import { CurrentUser } from "../auth/decorators/current-user.decorator";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { AuthUser } from "../auth/strategies/jwt.strategy";
import { ZodValidationPipe } from "../common/zod-validation.pipe";
import { InstanceOwnerGuard } from "../instance/instance-owner.guard";
import { ApiZodBody, ApiZodResponse } from "../openapi/openapi";
import {
  CancelTestRunSchema, CreateTestProfileSchema, ListTestRunsSchema, PlanTestRunSchema, SaveTestProfileSchema, SaveTestWorkerSchema, SubmitTestRunSchema, SubmittedTestRunSchema,
  TestEngineSettingsSchema, TestPlanViewSchema, TestProfileViewSchema, TestResultsViewSchema, TestRunListSchema, TestRunViewSchema, TestWorkerViewSchema, UpdateTestEngineSettingsSchema,
  type CancelTestRunInput, type CreateTestProfileInput, type ListTestRunsInput, type PlanTestRunInput, type SaveTestProfileInput, type SaveTestWorkerInput, type SubmitTestRunInput,
  type UpdateTestEngineSettingsInput,
} from "./dto";
import { TestRunsService } from "./test-runs.service";

@ApiTags("test-runs")
@ApiSecurity("pat")
@Controller("test-runs")
@UseGuards(ApiAuthGuard, ScopesGuard)
export class TestRunsController {
  constructor(private readonly tests: TestRunsService) {}

  @Get()
  @ApiQuery({ name: "teamId", required: false })
  @ApiQuery({ name: "profileId", required: false })
  @ApiQuery({ name: "state", required: false, enum: ["active", "finished"] })
  @ApiQuery({ name: "cursor", required: false })
  @ApiQuery({ name: "limit", required: false })
  @ApiZodResponse(TestRunListSchema)
  list(@CurrentUser() user: AuthUser, @Query(new ZodValidationPipe(ListTestRunsSchema)) query: ListTestRunsInput) {
    return this.tests.list(user.userId, query);
  }

  /** What would run, where, and why it would wait. It changes nothing. */
  @Post("plan")
  @HttpCode(200)
  @RequireScopes("read")
  @ApiZodBody(PlanTestRunSchema)
  @ApiZodResponse(TestPlanViewSchema)
  plan(@CurrentUser() user: AuthUser, @Body(new ZodValidationPipe(PlanTestRunSchema)) body: PlanTestRunInput) {
    return this.tests.plan(user.userId, body);
  }

  @Post()
  @HttpCode(202)
  @RequireScopes("tests")
  @ApiZodBody(SubmitTestRunSchema)
  @ApiZodResponse(SubmittedTestRunSchema, { status: 202 })
  submit(@CurrentUser() user: AuthUser, @Body(new ZodValidationPipe(SubmitTestRunSchema)) body: SubmitTestRunInput) {
    return this.tests.submit(user.userId, body);
  }

  @Get(":id")
  @ApiZodResponse(TestRunViewSchema)
  get(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.tests.get(user.userId, id);
  }

  @Get(":id/results")
  @RequireScopes("read:logs")
  @ApiZodResponse(TestResultsViewSchema)
  results(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.tests.results(user.userId, id);
  }

  @Post(":id/cancel")
  @HttpCode(200)
  @RequireScopes("tests")
  @ApiZodBody(CancelTestRunSchema)
  @ApiZodResponse(TestRunViewSchema)
  cancel(@CurrentUser() user: AuthUser, @Param("id") id: string, @Body(new ZodValidationPipe(CancelTestRunSchema)) body: CancelTestRunInput) {
    return this.tests.cancel(user.userId, id, body.reason);
  }
}

/** What a test run may be. A profile decides the command that runs on a server, so it takes the scope that a deploy does. */
@ApiTags("test-runs")
@ApiSecurity("pat")
@Controller("test-profiles")
@UseGuards(ApiAuthGuard, ScopesGuard)
export class TestProfilesController {
  constructor(private readonly tests: TestRunsService) {}

  @Get()
  @ApiQuery({ name: "teamId", required: false })
  @ApiZodResponse(z.array(TestProfileViewSchema))
  list(@CurrentUser() user: AuthUser, @Query("teamId") teamId?: string) {
    return this.tests.listProfiles(user.userId, teamId || undefined);
  }

  @Post()
  @RequireScopes("deploy")
  @ApiZodBody(CreateTestProfileSchema)
  @ApiZodResponse(TestProfileViewSchema, { status: 201 })
  create(@CurrentUser() user: AuthUser, @Body(new ZodValidationPipe(CreateTestProfileSchema)) body: CreateTestProfileInput) {
    return this.tests.createProfile(user.userId, body);
  }

  @Put(":id")
  @RequireScopes("deploy")
  @ApiZodBody(SaveTestProfileSchema)
  @ApiZodResponse(TestProfileViewSchema)
  update(@CurrentUser() user: AuthUser, @Param("id") id: string, @Body(new ZodValidationPipe(SaveTestProfileSchema)) body: SaveTestProfileInput) {
    return this.tests.updateProfile(user.userId, id, body);
  }

  @Delete(":id")
  @HttpCode(204)
  remove(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.tests.deleteProfile(user.userId, id);
  }
}

/** Which servers run tests, and how much of each. */
@ApiTags("test-runs")
@ApiSecurity("pat")
@Controller("test-workers")
@UseGuards(ApiAuthGuard, ScopesGuard)
export class TestWorkersController {
  constructor(private readonly tests: TestRunsService) {}

  @Get()
  @ApiQuery({ name: "teamId", required: false })
  @ApiZodResponse(z.array(TestWorkerViewSchema))
  list(@CurrentUser() user: AuthUser, @Query("teamId") teamId?: string) {
    return this.tests.workers(user.userId, teamId || undefined);
  }

  @Put(":serverId")
  @RequireScopes("admin")
  @ApiZodBody(SaveTestWorkerSchema)
  @ApiZodResponse(TestWorkerViewSchema)
  save(@CurrentUser() user: AuthUser, @Param("serverId") serverId: string, @Body(new ZodValidationPipe(SaveTestWorkerSchema)) body: SaveTestWorkerInput) {
    return this.tests.saveWorker(user.userId, serverId, body);
  }

  @Delete(":serverId")
  @HttpCode(204)
  remove(@CurrentUser() user: AuthUser, @Param("serverId") serverId: string) {
    return this.tests.removeWorker(user.userId, serverId);
  }
}

/** The owner's switch; a session route like the other instance settings. */
@ApiTags("instance")
@ApiCookieAuth("session")
@Controller("instance/test-engine")
@UseGuards(JwtAuthGuard, InstanceOwnerGuard)
export class TestEngineSettingsController {
  constructor(private readonly tests: TestRunsService) {}

  @Get()
  @ApiZodResponse(TestEngineSettingsSchema)
  get() {
    return this.tests.settings();
  }

  @Put()
  @ApiZodBody(UpdateTestEngineSettingsSchema)
  @ApiZodResponse(TestEngineSettingsSchema)
  update(@CurrentUser() user: AuthUser, @Body(new ZodValidationPipe(UpdateTestEngineSettingsSchema)) body: UpdateTestEngineSettingsInput) {
    return this.tests.setEnabled(user.userId, body.enabled);
  }
}
