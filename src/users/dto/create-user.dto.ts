import { Transform } from 'class-transformer';
import {
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsIn,
  IsBoolean,
  IsEmail,
  IsEnum,
  IsNotEmpty,
  IsOptional,
  IsString,
  MaxLength,
  MinLength,
} from 'class-validator';
import { ApiRole } from '../../common/auth/roles';

const trim = () =>
  Transform(({ value }) => (typeof value === 'string' ? value.trim() : value));

const lower = () =>
  Transform(({ value }) =>
    typeof value === 'string' ? value.trim().toLowerCase() : value
  );

/**
 * POST /users — Super Admin creates a Portfolio Manager login.
 *
 * This endpoint creates Portfolio Managers only. UsersService fixes the role
 * server-side and IGNORES `role` below, so the rule holds for a direct API call
 * and not just for the UI, which no longer shows a role selector.
 *
 * `role` is kept, optional, purely for backward compatibility: an older client
 * still posting `role: 'portfolio_manager'` should succeed rather than 400. It
 * is validated so a malformed value is still rejected cleanly, but its value
 * has no effect on what gets created.
 */
export class CreateUserDto {
  @IsString()
  @IsNotEmpty({ message: 'First name is required' })
  @MaxLength(80)
  @trim()
  firstName!: string;

  @IsString()
  @IsNotEmpty({ message: 'Last name is required' })
  @MaxLength(80)
  @trim()
  lastName!: string;

  @IsEmail({}, { message: 'Enter a valid email address' })
  @MaxLength(254)
  @lower()
  email!: string;

  @IsString()
  @MinLength(8, { message: 'Password must be at least 8 characters' })
  @MaxLength(128)
  password!: string;

  @IsEnum(ApiRole, { message: 'Choose a valid role' })
  @lower()
  @IsOptional()
  role?: ApiRole;

  @IsString()
  @MaxLength(120)
  @trim()
  @IsOptional()
  organization?: string;

  @IsBoolean()
  @IsOptional()
  active?: boolean;

  /**
   * The books this login may work in: INDIA, US, or both. Omitted on create
   * means both. Only Portfolio Managers and Research Analysts are restricted.
   */
  @IsArray()
  @ArrayMinSize(1, { message: 'Choose at least one book' })
  @ArrayUnique()
  @IsIn(['INDIA', 'US'], { each: true, message: 'Choose India, US, or both' })
  @IsOptional()
  markets?: Array<'INDIA' | 'US'>;

  /**
   * RM / Analyst only: the Advisor / Principal they work under. Required when
   * the role is research_analyst, ignored otherwise.
   */
  @IsString()
  @IsOptional()
  principalId?: string | null;
}
