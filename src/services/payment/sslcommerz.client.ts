const SSL_SANDBOX_INIT_URL = "https://sandbox.sslcommerz.com/gwprocess/v4/api.php";
const SSL_LIVE_INIT_URL = "https://securepay.sslcommerz.com/gwprocess/v4/api.php";
const SSL_SANDBOX_VALIDATE_URL = "https://sandbox.sslcommerz.com/validator/api/validationserverAPI.php";
const SSL_LIVE_VALIDATE_URL = "https://securepay.sslcommerz.com/validator/api/validationserverAPI.php";
const SSL_SANDBOX_QUERY_URL = "https://sandbox.sslcommerz.com/validator/api/merchantTransIDvalidationAPI.php";
const SSL_LIVE_QUERY_URL = "https://securepay.sslcommerz.com/validator/api/merchantTransIDvalidationAPI.php";

export interface SslCommerzConfig {
  storeId: string;
  storePassword: string;
  isSandbox: boolean;
}

export interface SslCommerzInitParams extends SslCommerzConfig {
  totalAmount: string;
  currency: string;
  tranId: string;
  successUrl: string;
  failUrl: string;
  cancelUrl: string;
  ipnUrl: string;
  cusName: string;
  cusEmail: string;
  cusPhone: string;
  cusAdd1: string;
  cusCity: string;
  cusCountry: string;
  cusPostcode: string;
  productName: string;
  productCategory: string;
  productProfile: string;
  numOfItem?: number;
  valueA?: string;
  valueB?: string;
  valueC?: string;
  valueD?: string;
}

export interface SslCommerzInitResponse {
  status: string;
  failedReason: string;
  sessionKey: string;
  gatewayPageUrl: string;
  raw: string;
}

export interface SslCommerzValidationResponse {
  status: string;
  tranId: string;
  valId: string;
  amount: string;
  currency: string;
  bankTranId: string;
  raw: string;
}

function pickString(obj: Record<string, unknown>, keys: string[]): string {
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === "string" && value.trim() !== "") return value.trim();
    if (typeof value === "number") return String(value);
  }
  return "";
}

export async function initiateSSLCommerz(
  params: SslCommerzInitParams,
): Promise<SslCommerzInitResponse> {
  const endpoint = params.isSandbox ? SSL_SANDBOX_INIT_URL : SSL_LIVE_INIT_URL;
  const form = new URLSearchParams();
  form.set("store_id", params.storeId);
  form.set("store_passwd", params.storePassword);
  form.set("total_amount", params.totalAmount);
  form.set("currency", params.currency);
  form.set("tran_id", params.tranId);
  form.set("success_url", params.successUrl);
  form.set("fail_url", params.failUrl);
  form.set("cancel_url", params.cancelUrl);
  if (params.ipnUrl) form.set("ipn_url", params.ipnUrl);
  form.set("cus_name", params.cusName);
  form.set("cus_email", params.cusEmail);
  form.set("cus_phone", params.cusPhone);
  form.set("cus_add1", params.cusAdd1);
  form.set("cus_city", params.cusCity);
  form.set("cus_country", params.cusCountry);
  if (params.cusPostcode) form.set("cus_postcode", params.cusPostcode);
  form.set("product_name", params.productName);
  form.set("product_category", params.productCategory);
  form.set("product_profile", params.productProfile);
  form.set("shipping_method", "NO");
  form.set("num_of_item", String(params.numOfItem ?? 1));
  form.set("value_a", params.valueA ?? "");
  form.set("value_b", params.valueB ?? "");
  form.set("value_c", params.valueC ?? "");
  form.set("value_d", params.valueD ?? "");

  const response = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: form.toString(),
    signal: AbortSignal.timeout(20_000),
  });
  const raw = await response.text();

  let data: Record<string, unknown>;
  try {
    data = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    throw new Error(`SSLCommerz initiate parse error: ${raw}`);
  }

  const status = pickString(data, ["status"]).toUpperCase();
  const gatewayPageUrl = pickString(data, [
    "GatewayPageURL",
    "gatewayPageURL",
    "gatewayPageUrl",
    "redirectGatewayURL",
    "redirectGatewayUrl",
  ]);
  const sessionKey = pickString(data, ["sessionkey", "sessionKey"]);

  if (!status.startsWith("SUCCESS") || !gatewayPageUrl) {
    const reason =
      pickString(data, ["failedreason", "failedReason", "error"]) ||
      raw ||
      "Unknown SSLCommerz error";
    throw new Error(`SSLCommerz initiate failed: ${reason}`);
  }

  return {
    status,
    failedReason: "",
    sessionKey,
    gatewayPageUrl,
    raw,
  };
}

export async function validateSSLCommerzPayment(
  config: SslCommerzConfig,
  valId: string,
): Promise<SslCommerzValidationResponse> {
  const endpoint = config.isSandbox ? SSL_SANDBOX_VALIDATE_URL : SSL_LIVE_VALIDATE_URL;
  const query = new URLSearchParams({
    val_id: valId,
    store_id: config.storeId,
    store_passwd: config.storePassword,
    format: "json",
  });

  const response = await fetch(`${endpoint}?${query.toString()}`, {
    method: "GET",
    signal: AbortSignal.timeout(20_000),
  });
  const raw = await response.text();

  let data: Record<string, unknown>;
  try {
    data = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    throw new Error(`SSLCommerz validation parse error: ${raw}`);
  }

  return {
    status: pickString(data, ["status"]),
    tranId: pickString(data, ["tran_id", "tranId"]),
    valId: pickString(data, ["val_id", "valId"]),
    amount: pickString(data, ["amount"]),
    currency: pickString(data, ["currency"]),
    bankTranId: pickString(data, ["bank_tran_id", "bankTranId"]),
    raw,
  };
}

/**
 * Transaction Query API by merchant tran_id — used when a redirect/IPN arrives
 * without a val_id, so success is never trusted from client-supplied params.
 */
export async function querySSLCommerzByTranId(
  config: SslCommerzConfig,
  tranId: string,
): Promise<SslCommerzValidationResponse> {
  const endpoint = config.isSandbox ? SSL_SANDBOX_QUERY_URL : SSL_LIVE_QUERY_URL;
  const query = new URLSearchParams({
    tran_id: tranId,
    store_id: config.storeId,
    store_passwd: config.storePassword,
    format: "json",
  });

  const response = await fetch(`${endpoint}?${query.toString()}`, {
    method: "GET",
    signal: AbortSignal.timeout(20_000),
  });
  const raw = await response.text();

  let data: Record<string, unknown>;
  try {
    data = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    throw new Error(`SSLCommerz transaction query parse error: ${raw}`);
  }

  const element = Array.isArray(data.element)
    ? (data.element[0] as Record<string, unknown> | undefined)
    : undefined;
  const source = element ?? data;

  return {
    status: pickString(source, ["status"]) || pickString(data, ["status"]),
    tranId: pickString(source, ["tran_id", "tranId"]) || tranId,
    valId: pickString(source, ["val_id", "valId"]),
    amount: pickString(source, ["amount"]),
    currency: pickString(source, ["currency"]),
    bankTranId: pickString(source, ["bank_tran_id", "bankTranId"]),
    raw,
  };
}
