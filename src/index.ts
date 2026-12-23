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
    app.listen(env.PORT, () => {
      console.log(`VESTRA API running on http://localhost:${env.PORT}/api/v1`);
    });
  } catch (err) {
    console.error("Failed to start server:", err);
    process.exit(1);
  }
}

void start();
