import app from "./app";
import { env } from "./config/env";
import { verifyDatabaseConnection } from "./config/db";
import { CategoryModel } from "./models/category.model";
import { CurrencyModel } from "./models/currency.model";
import { FaqModel } from "./models/faq.model";
import { ImageComplianceModel } from "./models/image-compliance.model";
import { ImageStandardModel } from "./models/image-standard.model";
import { LanguageModel } from "./models/language.model";
import { LookModel } from "./models/look.model";
import { MediaModel } from "./models/media.model";
import { PaymentMethodModel } from "./models/payment-method.model";
import { PaymentModel } from "./models/payment.model";
import { CartModel } from "./models/cart.model";
import { CouponModel } from "./models/coupon.model";
import { OrderModel } from "./models/order.model";
import { ProductCommentModel } from "./models/product-comment.model";
import { ProductLikeModel } from "./models/product-like.model";
import { ProductModel } from "./models/product.model";
import { SiteSettingsModel } from "./models/site-settings.model";
import { TranslationModel } from "./models/translation.model";
import { UserModel } from "./models/user.model";
import { HrmSchema } from "./models/hrm/schema.model";
import { SalesmanModel } from "./models/salesman.model";
import { HrmWorkforceService } from "./services/hrm/workforce.service";

const HRM_AUTOMATION_INTERVAL_MS = 30_000;
let hrmAutomationRunning = false;

async function runHrmAutomationTick(): Promise<void> {
  if (hrmAutomationRunning) return;
  hrmAutomationRunning = true;
  try {
    const result = await HrmWorkforceService.runAutomationTick();
    if (
      result.schedules.records_created > 0 ||
      result.schedules.records_updated > 0 ||
      result.auto_clock_out.auto_clocked_out > 0
    ) {
      console.log(
        `[HRM automation] daily schedule dates=${result.schedules.dates_processed}, created=${result.schedules.records_created}, updated=${result.schedules.records_updated}, auto-clocked-out=${result.auto_clock_out.auto_clocked_out}`,
      );
    }
  } catch (err) {
    console.error(
      "[HRM automation] tick failed:",
      err instanceof Error ? err.message : err,
    );
  } finally {
    hrmAutomationRunning = false;
  }
}

async function start() {
  try {
    await verifyDatabaseConnection();
    await UserModel.ensureProfileColumns();
    await MediaModel.ensureTable();
    await LanguageModel.ensureTable();
    await LanguageModel.seedDefaults();
    await CurrencyModel.ensureTable();
    await CurrencyModel.seedDefaults();
    await TranslationModel.ensureTable();
    await TranslationModel.seedDefaults();
    await FaqModel.ensureTable();
    await PaymentMethodModel.ensureTable();
    await CartModel.ensureTable();
    await CouponModel.ensureTable();
    await OrderModel.ensureTable();
    await PaymentModel.ensureTable();
    await SiteSettingsModel.ensureTable();
    await CategoryModel.ensureTable();
    await ProductModel.ensureTable();
    await LookModel.ensureTable();
    await ProductLikeModel.ensureTable();
    await ProductCommentModel.ensureTable();
    await ImageStandardModel.ensureTable();
    await ImageStandardModel.seedDefaults();
    await ImageComplianceModel.ensureTable();
    await HrmSchema.ensureTables();
    await HrmSchema.seedDefaults();
    await SalesmanModel.ensureTables();
    app.listen(env.PORT, () => {
      console.log(`VESTRA API running on http://localhost:${env.PORT}/api/v1`);
      // Server-side HRM automation: record completed calendar days from
      // recurring work patterns (post-day job) and auto clock-out open
      // attendance one minute after the effective shift end.
      void runHrmAutomationTick();
      const timer = setInterval(() => {
        void runHrmAutomationTick();
      }, HRM_AUTOMATION_INTERVAL_MS);
      timer.unref?.();
    });
  } catch (err) {
    console.error("Failed to start server:", err);
    process.exit(1);
  }
}

void start();
