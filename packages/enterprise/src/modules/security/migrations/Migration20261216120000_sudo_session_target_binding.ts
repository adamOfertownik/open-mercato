import { Migration } from '@mikro-orm/migrations';

export class Migration20261216120000_sudo_session_target_binding extends Migration {

  override async up(): Promise<void> {
    this.addSql(`alter table "sudo_sessions" add column "target_identifier" text null;`);
  }

  override async down(): Promise<void> {
    this.addSql(`alter table "sudo_sessions" drop column "target_identifier";`);
  }

}
