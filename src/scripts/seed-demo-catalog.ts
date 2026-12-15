import fs from "node:fs";
import path from "node:path";
import { query } from "../config/db";
import { CategoryModel } from "../models/category.model";
import { LookModel } from "../models/look.model";
import { MediaModel } from "../models/media.model";
import { ProductModel } from "../models/product.model";
import { CloudinaryService, mapMediaType } from "../services/cloudinary.service";

const CLIENT_PUBLIC_DEMO_DIR = path.resolve(
  __dirname,
  "../../../vestra-ecommerce/public/demo-assets",
);

const RUNWAY_ASSET = "https://reel-ref-try-the-look.vercel.app/assets/";
const HIGGS_CF = "https://d8j0ntlcm91z4.cloudfront.net/user_38xzZboKViGWJOttwIXH07lWA1P/";
const higgs = (file: string, width = 1080) =>
  `https://images.higgs.ai/?default=1&output=webp&url=${encodeURIComponent(HIGGS_CF + file)}&w=${width}&q=85`;

interface AssetSpec {
  key: string;
  subDir: "looks" | "products";
  filename: string;
  url: string;
  modelName: "look" | "product" | "category";
  folder: string;
}

const ASSETS: AssetSpec[] = [
  // 6 Look / Model images
  { key: "look-1", subDir: "looks", filename: "original-look-1.webp", url: `${RUNWAY_ASSET}original-look-1.webp`, modelName: "look", folder: "vestra/looks" },
  { key: "look-2", subDir: "looks", filename: "original-look-2.webp", url: `${RUNWAY_ASSET}original-look-2.webp`, modelName: "look", folder: "vestra/looks" },
  { key: "look-3", subDir: "looks", filename: "original-look-3.webp", url: `${RUNWAY_ASSET}original-look-3.webp`, modelName: "look", folder: "vestra/looks" },
  { key: "look-4", subDir: "looks", filename: "original-look-4.webp", url: `${RUNWAY_ASSET}original-look-4.webp`, modelName: "look", folder: "vestra/looks" },
  { key: "look-5", subDir: "looks", filename: "original-look-5.webp", url: `${RUNWAY_ASSET}original-look-5.webp`, modelName: "look", folder: "vestra/looks" },
  { key: "look-6", subDir: "looks", filename: "original-look-6.webp", url: `${RUNWAY_ASSET}original-look-6.webp`, modelName: "look", folder: "vestra/looks" },

  // 8 Runway & Footwear Products
  { key: "prod-jordan-12", subDir: "products", filename: "source-tatum-5-orbit-copy.webp", url: `${RUNWAY_ASSET}source-tatum-5-orbit-copy.webp`, modelName: "product", folder: "vestra/products" },
  { key: "prod-tshirt", subDir: "products", filename: "source-tshirt.webp", url: `${RUNWAY_ASSET}source-tshirt.webp`, modelName: "product", folder: "vestra/products" },
  { key: "prod-sweatshirt", subDir: "products", filename: "source-sweatshirt.webp", url: `${RUNWAY_ASSET}source-sweatshirt.webp`, modelName: "product", folder: "vestra/products" },
  { key: "prod-tatum-5", subDir: "products", filename: "source-tatum-5-orbit.webp", url: `${RUNWAY_ASSET}source-tatum-5-orbit.webp`, modelName: "product", folder: "vestra/products" },
  { key: "prod-hoodie-black", subDir: "products", filename: "source-hoodie-black.webp", url: `${RUNWAY_ASSET}source-hoodie-black.webp`, modelName: "product", folder: "vestra/products" },
  { key: "prod-sweatshirt-plus", subDir: "products", filename: "source-sweatshirt-plus.webp", url: `${RUNWAY_ASSET}source-sweatshirt-plus.webp`, modelName: "product", folder: "vestra/products" },
  { key: "prod-hoodie", subDir: "products", filename: "source-hoodie.webp", url: `${RUNWAY_ASSET}source-hoodie.webp`, modelName: "product", folder: "vestra/products" },
  { key: "prod-luka-5", subDir: "products", filename: "source-air-jordan-12-retro-copy.webp", url: `${RUNWAY_ASSET}source-air-jordan-12-retro-copy.webp`, modelName: "product", folder: "vestra/products" },

  // 4 Hoodie Collection Studio items
  { key: "prod-alpine-puffer", subDir: "products", filename: "alpine-puffer.webp", url: higgs("hf_20261115_071402_80cf9c12-dd74-45cf-a639-1f8580543ff3.png"), modelName: "product", folder: "vestra/products" },
  { key: "prod-ridge-fleece", subDir: "products", filename: "ridge-fleece.webp", url: higgs("hf_20261115_071402_63307d14-96fd-4b18-bae5-034018df0692.png"), modelName: "product", folder: "vestra/products" },
  { key: "prod-drift-shell", subDir: "products", filename: "drift-shell.webp", url: higgs("hf_20261115_071402_01ef6ea1-a2e6-4d0d-83ce-cbae31202ccc.png"), modelName: "product", folder: "vestra/products" },
  { key: "prod-harbor-parka", subDir: "products", filename: "harbor-parka.webp", url: higgs("hf_20261115_071400_47a4d43c-8f7c-4f0a-b860-1dc753202b92.png"), modelName: "product", folder: "vestra/products" },
];

async function downloadToPublic(spec: AssetSpec): Promise<string> {
  const targetDir = path.join(CLIENT_PUBLIC_DEMO_DIR, spec.subDir);
  fs.mkdirSync(targetDir, { recursive: true });
  const localPath = path.join(targetDir, spec.filename);

  if (fs.existsSync(localPath) && fs.statSync(localPath).size > 1000) {
    return localPath;
  }

  const res = await fetch(spec.url);
  if (!res.ok) {
    throw new Error(`Failed to download ${spec.url}: ${res.status} ${res.statusText}`);
  }
  const arrayBuffer = await res.arrayBuffer();
  fs.writeFileSync(localPath, Buffer.from(arrayBuffer));
  console.log(`  [downloaded] public/demo-assets/${spec.subDir}/${spec.filename}`);
  return localPath;
}

async function uploadToCloudinaryAndMedia(
  spec: AssetSpec,
  localPath: string,
): Promise<{ id: number; url: string }> {
  // Check if already uploaded to media table
  const existing = await query<{ id: number; secure_url: string }>(
    `SELECT id, secure_url FROM media
     WHERE original_name = $1 AND folder = $2 AND deleted_at IS NULL
     ORDER BY id DESC LIMIT 1`,
    [spec.filename, spec.folder],
  );
  if (existing.rows[0]) {
    return { id: Number(existing.rows[0].id), url: existing.rows[0].secure_url };
  }

  const buffer = fs.readFileSync(localPath);
  const uploaded = await CloudinaryService.uploadBuffer(buffer, spec.filename, {
    folder: spec.folder,
    modelName: spec.modelName,
  });

  const record = await MediaModel.create({
    imageId: uploaded.publicId,
    publicUrl: uploaded.url,
    secureUrl: uploaded.secureUrl,
    resourceType: uploaded.resourceType,
    format: uploaded.format,
    type: mapMediaType(uploaded.resourceType, uploaded.format),
    modelName: spec.modelName,
    modelId: null,
    folder: spec.folder,
    size: uploaded.bytes,
    width: uploaded.width,
    height: uploaded.height,
    originalName: spec.filename,
  });

  console.log(`  [cloudinary] ${spec.filename} -> ${record.secure_url} (media #${record.id})`);
  return { id: Number(record.id), url: record.secure_url };
}

async function main() {
  console.log("1. Ensuring database tables exist...");
  await MediaModel.ensureTable();
  await CategoryModel.ensureTable();
  await ProductModel.ensureTable();
  await LookModel.ensureTable();

  console.log(`2. Downloading ${ASSETS.length} demo images into ${CLIENT_PUBLIC_DEMO_DIR}...`);
  const uploadedMap = new Map<string, { id: number; url: string }>();

  for (const spec of ASSETS) {
    const localPath = await downloadToPublic(spec);
    const media = await uploadToCloudinaryAndMedia(spec, localPath);
    uploadedMap.set(spec.key, media);
  }

  const getMedia = (key: string) => {
    const m = uploadedMap.get(key);
    if (!m) throw new Error(`Missing uploaded asset: ${key}`);
    return m;
  };

  console.log("3. Seeding 5 Categories...");
  const categorySpecs = [
    {
      slug: "outerwear",
      name: { en: "Outerwear", bn: "আউটারওয়্যার" },
      title: { en: "Structured Outerwear", bn: "স্ট্রাকচার্ড আউটারওয়্যার" },
      description: {
        en: "Structured silhouettes for shifting weather",
        bn: "যেকোনো আবহাওয়ার জন্য স্ট্রাকচার্ড ডিজাইন",
      },
      assetKey: "look-1",
      sort_order: 1,
    },
    {
      slug: "knitwear",
      name: { en: "Knitwear", bn: "নিটওয়্যার" },
      title: { en: "Heavyweight Knitwear", bn: "হেভিওয়েট নিটওয়্যার" },
      description: {
        en: "Heavyweight loopback & alpine-washed wool",
        bn: "হেভিওয়েট লুপব্যাক এবং প্রিমিয়াম উল",
      },
      assetKey: "look-4",
      sort_order: 2,
    },
    {
      slug: "footwear",
      name: { en: "Footwear", bn: "ফুটওয়্যার" },
      title: { en: "Architectural Footwear", bn: "আর্কিটেকচারাল ফুটওয়্যার" },
      description: {
        en: "Architectural runners & tonal leather lows",
        bn: "আধুনিক রানার এবং প্রিমিয়াম লেদার স্নিকার্স",
      },
      assetKey: "look-3",
      sort_order: 3,
    },
    {
      slug: "hoodies",
      name: { en: "Hoodies", bn: "হুডি" },
      title: { en: "Signature Hoodies", bn: "সিগনেচার হুডি" },
      description: {
        en: "460 gsm combed organic cotton fleece",
        bn: "৪৬০ জিএসএম অর্গানিক কটন ফ্লিস হুডি",
      },
      assetKey: "look-6",
      sort_order: 4,
    },
    {
      slug: "essentials",
      name: { en: "Essentials", bn: "এসেনশিয়ালস" },
      title: { en: "Everyday Essentials", bn: "দৈনন্দিন এসেনশিয়ালস" },
      description: {
        en: "Boxy 280 gsm tees & everyday layers",
        bn: "২৮০ জিএসএম প্রিমিয়াম টি-শার্ট ও লেয়ার্স",
      },
      assetKey: "look-2",
      sort_order: 5,
    },
  ];

  const categoryIds = new Map<string, number>();
  for (const c of categorySpecs) {
    const img = getMedia(c.assetKey);
    const existing = await CategoryModel.findBySlug(c.slug);
    if (existing) {
      await CategoryModel.update(existing.id, {
        name: c.name,
        title: c.title,
        description: c.description,
        imageUrl: img.url,
        imageId: img.id,
        status: "enable",
        sortOrder: c.sort_order,
      });
      categoryIds.set(c.slug, existing.id);
    } else {
      const created = await CategoryModel.create({
        slug: c.slug,
        name: c.name,
        title: c.title,
        description: c.description,
        imageUrl: img.url,
        imageId: img.id,
        status: "enable",
        sortOrder: c.sort_order,
      });
      categoryIds.set(c.slug, created.id);
    }
  }

  console.log("4. Seeding 12 Products (Runway, Footwear, Hoodies & Studio Outerwear)...");
  const shoeVariants = ["40", "41", "42", "43", "44", "45", "46"].map((size) => ({
    id: `eu-${size}`,
    size,
    stock: 12,
    available: true,
  }));
  const apparelVariants = ["S", "M", "L", "XL"].map((size) => ({
    id: `sz-${size.toLowerCase()}`,
    size,
    stock: 18,
    available: true,
  }));

  const productSpecs = [
    {
      slug: "tatum-5-orbit-copy",
      name: { en: "Air Jordan 12 Retro", bn: "এয়ার জর্ডান ১২ রেট্রো" },
      title: { en: "Urban Step · Architectural Runner", bn: "আর্বান স্টেপ · আর্কিটেকচারাল রানার" },
      description: {
        en: "Low-top architectural runner in ice-grey nubuck and cream mesh, anchored by a sculpted dark espresso swoosh and tonal heel counter.",
        bn: "আইস-গ্রে নুবাক এবং ক্রিম মেশে তৈরি লো-টপ আর্কিটেকচারাল রানার।",
      },
      categorySlug: "footwear",
      product_type: "Shoes",
      subcategory: "Sneakers",
      price: 149,
      discount_price: null as number | null,
      stock_quantity: 42,
      assetKey: "prod-jordan-12",
      extraAssets: ["look-1"],
      variants: shoeVariants,
      attributes: { Upper: "60% Recycled Nubuck, 40% Mesh", Sole: "Dual-Density EVA", Fit: "True to EU Sizing" },
      detailed_info: {
        badge: "ARCHIVE EDITION",
        fit_note: "True to EU sizing. Take your usual size.",
        accordion: [
          { title: "Description", body: "Low-top architectural runner in ice-grey nubuck and cream mesh, anchored by a sculpted dark espresso swoosh and tonal heel counter." },
          { title: "Materials", body: "Upper: 60% recycled nubuck, 40% technical open-cell mesh. Sole: dual-density EVA midsole with vulcanized rubber tread." },
          { title: "Size guide", body: "EU 40: 25.5 cm. EU 42: 26.8 cm. EU 44: 28.2 cm. EU 46: 29.5 cm." },
          { title: "Shipping & returns", body: "Complimentary express dispatch within 24 hours. Free 30-day returns." },
        ],
        hotspots: [
          { left: 48, top: 32, label: "Nubuck upper", copy: "Matte ice-stone nubuck panels stitched with recessed tonal seams." },
          { left: 38, top: 52, label: "Contoured collar", copy: "Memory-foam ankle collar shaped for zero heel slip." },
          { left: 62, top: 68, label: "Dual-density sole", copy: "Cushioned lightweight EVA core wrapped in street rubber." },
        ],
      },
    },
    {
      slug: "tatum-5-orbit",
      name: { en: "Tatum 5 Orbit", bn: "ট্যাটাম ৫ অরবিট" },
      title: { en: "Flexstep · Court Leather Low", bn: "ফ্লেক্সস্টেপ · কোর্ট লেদার লো" },
      description: {
        en: "Court-inspired silhouette in crisp white tumbled leather with obsidian collar trim, textured stone mudguard and subtle crimson eyelets.",
        bn: "সাদা টাম্বলড লেদার এবং অবসিডিয়ান কলার ট্রিমে তৈরি কোর্ট-ইন্সপায়ার্ড স্নিকার্স।",
      },
      categorySlug: "footwear",
      product_type: "Shoes",
      subcategory: "Running Shoes",
      price: 149,
      discount_price: 135,
      stock_quantity: 36,
      assetKey: "prod-tatum-5",
      extraAssets: ["look-5"],
      variants: shoeVariants,
      attributes: { Upper: "Full-Grain Tumbled Leather", Outsole: "Herringbone Rubber", Fit: "True to EU Sizing" },
      detailed_info: {
        badge: "NEW SEASON",
        fit_note: "True to EU sizing. Half sizes should size up.",
        accordion: [
          { title: "Description", body: "Court-inspired silhouette in crisp white tumbled leather with obsidian collar trim, textured stone mudguard and subtle crimson eyelets." },
          { title: "Materials", body: "Upper: full-grain leather with embossed stone-print overlays. Outsole: solid herringbone rubber." },
          { title: "Shipping & returns", body: "Ships in 1–2 business days with tracked courier. Free 30-day returns." },
        ],
        hotspots: [
          { left: 47, top: 34, label: "Tumbled leather", copy: "Supple full-grain leather panels that crease cleanly over time." },
          { left: 37, top: 54, label: "Textured mudguard", copy: "Signature embossed stone overlay reinforcing toe and heel." },
        ],
      },
    },
    {
      slug: "air-jordan-12-retro-copy",
      name: { en: "Luka 5", bn: "লুকা ৫" },
      title: { en: "Vibewalk · Monochrome Leather Low", bn: "ভাইবওয়াক · মনোক্রোম লেদার লো" },
      description: {
        en: "Minimal monochrome low-top in matte obsidian leather set over a crisp chalk-white cupsole. Quiet proportions built for wide denim.",
        bn: "ম্যাট অবসিডিয়ান লেদার এবং সাদা কাপসোলে তৈরি মিনিমাল লো-টপ স্নিকার্স।",
      },
      categorySlug: "footwear",
      product_type: "Shoes",
      subcategory: "Casual Shoes",
      price: 149,
      discount_price: null,
      stock_quantity: 28,
      assetKey: "prod-luka-5",
      extraAssets: ["look-2"],
      variants: shoeVariants,
      attributes: { Upper: "Matte Calfskin Leather", Footbed: "Cork-Topped PU", Outsole: "Stitched Cupsole" },
      detailed_info: {
        badge: "LIMITED RUN",
        fit_note: "True to EU sizing. Relaxed forefoot volume.",
        accordion: [
          { title: "Description", body: "Minimal monochrome low-top in matte obsidian leather set over a crisp chalk-white cupsole." },
          { title: "Materials", body: "Upper: smooth matte calfskin leather. Outsole: stitched rubber cupsole." },
        ],
      },
    },
    {
      slug: "tshirt",
      name: { en: "Tshirt", bn: "হেভিওয়েট টি-শার্ট" },
      title: { en: "280 GSM Combed Cotton Jersey", bn: "২৮০ জিএসএম কটন জার্সি" },
      description: {
        en: "Cut in heavyweight 280 gsm combed cotton jersey with a boxy shoulder drop, reinforced rib neckline and clean studio drape.",
        bn: "২৮০ জিএসএম কমড কটন জার্সিতে তৈরি বক্সি ফিট প্রিমিয়াম টি-শার্ট।",
      },
      categorySlug: "essentials",
      product_type: "T-Shirt",
      subcategory: "Oversized T-Shirt",
      price: 199,
      discount_price: 169,
      stock_quantity: 64,
      assetKey: "prod-tshirt",
      extraAssets: ["look-5"],
      variants: apparelVariants,
      attributes: { Fabric: "100% Organic Cotton", Weight: "280 GSM", Fit: "Boxy Drop Shoulder" },
      detailed_info: {
        badge: "STUDIO EDIT",
        fit_note: "Model is 185 cm & wears size L.",
        accordion: [
          { title: "Description", body: "Cut in heavyweight 280 gsm combed cotton jersey with a boxy shoulder drop and reinforced rib neckline." },
          { title: "Materials", body: "Body: 100% organic long-staple cotton (280 gsm)." },
        ],
      },
    },
    {
      slug: "sweatshirt",
      name: { en: "Sweatshirt", bn: "লুপব্যাক সোয়েটশার্ট" },
      title: { en: "460 GSM Loopback French Terry", bn: "৪৬০ জিএসএম ফ্রেঞ্চ টেরি" },
      description: {
        en: "Engineered in heavyweight 460 gsm loopback French terry with structured drop shoulders, deep rib cuffs and a calm architectural silhouette.",
        bn: "৪৬০ জিএসএম হেভিওয়েট ফ্রেঞ্চ টেরিতে তৈরি স্ট্রাকচার্ড সোয়েটশার্ট।",
      },
      categorySlug: "knitwear",
      product_type: "Knitwear",
      subcategory: "Heavyweight Crew",
      price: 199,
      discount_price: null,
      stock_quantity: 50,
      assetKey: "prod-sweatshirt",
      extraAssets: ["look-3"],
      variants: apparelVariants,
      attributes: { Fabric: "100% Organic French Terry", Weight: "460 GSM", Fit: "Relaxed Studio" },
      detailed_info: {
        badge: "STUDIO EDIT",
        fit_note: "Model is 185 cm & wears size L.",
        accordion: [
          { title: "Description", body: "Engineered in heavyweight 460 gsm loopback French terry with structured drop shoulders and deep rib cuffs." },
        ],
      },
    },
    {
      slug: "sweatshirt-plus",
      name: { en: "Sweatshirt Plus", bn: "সোয়েটশার্ট প্লাস" },
      title: { en: "Olive Alpine-Washed Knit", bn: "অলিভ আলপাইন নিট" },
      description: {
        en: "Heavyweight alpine-washed cotton knitwear in a grounded olive palette with ribbed raglan sleeves.",
        bn: "অলিভ কালারের হেভিওয়েট আলপাইন-ওয়াশড কটন নিটওয়্যার।",
      },
      categorySlug: "knitwear",
      product_type: "Knitwear",
      subcategory: "Alpine Knit",
      price: 199,
      discount_price: null,
      stock_quantity: 38,
      assetKey: "prod-sweatshirt-plus",
      extraAssets: ["look-4"],
      variants: apparelVariants,
      attributes: { Fabric: "Heavyweight Combed Cotton", Weight: "480 GSM", Fit: "Relaxed" },
      detailed_info: {
        badge: "STUDIO EDIT",
        fit_note: "Model is 185 cm & wears size L.",
        accordion: [
          { title: "Description", body: "Heavyweight alpine-washed cotton knitwear in a grounded olive palette." },
        ],
      },
    },
    {
      slug: "hoodie-black",
      name: { en: "Hoodie Black", bn: "ব্ল্যাক ওভারসাইজড হুডি" },
      title: { en: "460 GSM Obsidian Double-Layer Hoodie", bn: "৪৬০ জিএসএম অবসিডিয়ান হুডি" },
      description: {
        en: "Signature obsidian hoodie in 460 gsm organic combed cotton fleece with a self-lined architectural double-layer hood.",
        bn: "৪৬০ জিএসএম অর্গানিক কটন ফ্লিসে তৈরি সিগনেচার ব্ল্যাক হুডি।",
      },
      categorySlug: "hoodies",
      product_type: "Hoodie",
      subcategory: "Oversized Hoodie",
      price: 199,
      discount_price: 179,
      stock_quantity: 55,
      assetKey: "prod-hoodie-black",
      extraAssets: ["look-6"],
      variants: apparelVariants,
      attributes: { Fabric: "100% Organic Cotton Fleece", Weight: "460 GSM", Hood: "Double-Layer Self-Lined" },
      detailed_info: {
        badge: "NEW SEASON",
        fit_note: "Model is 185 cm & wears size L.",
        accordion: [
          { title: "Description", body: "Signature obsidian hoodie in 460 gsm organic combed cotton fleece with a double-layer hood." },
        ],
      },
    },
    {
      slug: "hoodie",
      name: { en: "Hoodie", bn: "সিগনেচার পুলওভার হুডি" },
      title: { en: "460 GSM Studio Pullover Hoodie", bn: "৪৬০ জিএসএম স্টুডিও পুলওভার হুডি" },
      description: {
        en: "Everyday architectural pullover hoodie crafted from dense loopback cotton with tonal brushed trim and relaxed drape.",
        bn: "ঘন লুপব্যাক কটনে তৈরি প্রতিদিনের আরামদায়ক পুলওভার হুডি।",
      },
      categorySlug: "hoodies",
      product_type: "Hoodie",
      subcategory: "Pullover Hoodie",
      price: 199,
      discount_price: null,
      stock_quantity: 48,
      assetKey: "prod-hoodie",
      extraAssets: ["look-2"],
      variants: apparelVariants,
      attributes: { Fabric: "100% Organic Cotton", Weight: "460 GSM", Fit: "Boxy Studio Cut" },
      detailed_info: {
        badge: "NEW SEASON",
        fit_note: "Model is 185 cm & wears size L.",
        accordion: [
          { title: "Description", body: "Everyday architectural pullover hoodie crafted from dense loopback cotton." },
        ],
      },
    },
    {
      slug: "alpine-puffer",
      name: { en: "Alpine Puffer", bn: "আলপাইন পাফার হুডি জ্যাকেট" },
      title: { en: "Ice Grey Insulated Shell", bn: "আইস গ্রে ইনসুলেটেড শেল" },
      description: {
        en: "Cold-weather architectural insulated hooded puffer in matte ice-grey technical ripstop.",
        bn: "শীতকালীন আবহাওয়ার জন্য ম্যাট আইস-গ্রে ইনসুলেটেড হুডেড পাফার জ্যাকেট।",
      },
      categorySlug: "hoodies",
      product_type: "Hoodie",
      subcategory: "Zip-Up Hoodie",
      price: 238,
      discount_price: 215,
      stock_quantity: 30,
      assetKey: "prod-alpine-puffer",
      extraAssets: [],
      variants: apparelVariants,
      attributes: { Color: "Ice Grey", Shell: "Water-Repellent Ripstop", Fill: "Recycled Thermal Down" },
      detailed_info: {
        badge: "COLD WEATHER",
        fit_note: "Relaxed outer layer fit. Room for heavy knitwear underneath.",
        accordion: [
          { title: "Description", body: "Cold-weather architectural insulated hooded puffer engineered for sub-zero stillness." },
        ],
      },
    },
    {
      slug: "ridge-fleece",
      name: { en: "Ridge Fleece", bn: "রিজ ফ্লিস জ্যাকেট" },
      title: { en: "Sage High-Pile Technical Fleece", bn: "সেজ হাই-পাইল ফ্লিস" },
      description: {
        en: "High-pile sage thermal fleece zip jacket with structured mock collar and tonal concealed pockets.",
        bn: "স্ট্রাকচার্ড কলারসহ সেজ কালারের প্রিমিয়াম থার্মাল ফ্লিস জ্যাকেট।",
      },
      categorySlug: "outerwear",
      product_type: "Outerwear",
      subcategory: "Fleece Jacket",
      price: 148,
      discount_price: null,
      stock_quantity: 44,
      assetKey: "prod-ridge-fleece",
      extraAssets: [],
      variants: apparelVariants,
      attributes: { Color: "Sage", Fabric: "Recycled High-Pile Fleece", Closure: "Two-Way Matte Zip" },
      detailed_info: {
        badge: "NEW SEASON",
        fit_note: "True to size. Structured mock collar.",
        accordion: [
          { title: "Description", body: "High-pile sage thermal fleece zip jacket engineered for cold-weather layering." },
        ],
      },
    },
    {
      slug: "drift-shell",
      name: { en: "Drift Shell", bn: "ড্রিফট শেল হুডি জ্যাকেট" },
      title: { en: "Light Grey Weatherproof Hooded Shell", bn: "লাইট গ্রে ওয়েদারপ্রুফ শেল" },
      description: {
        en: "3-layer breathable weatherproof hooded shell jacket in light grey with storm-sealed chest zips.",
        bn: "৩-লেয়ার ওয়েদারপ্রুফ লাইট গ্রে হুডেড শেল জ্যাকেট।",
      },
      categorySlug: "hoodies",
      product_type: "Hoodie",
      subcategory: "Zip-Up Hoodie",
      price: 196,
      discount_price: null,
      stock_quantity: 35,
      assetKey: "prod-drift-shell",
      extraAssets: [],
      variants: apparelVariants,
      attributes: { Color: "Light Grey", Membrane: "3L Waterproof Breathable", Seams: "Fully Taped" },
      detailed_info: {
        badge: "TECHNICAL",
        fit_note: "Architectural shell fit. Take your usual size.",
        accordion: [
          { title: "Description", body: "3-layer breathable weatherproof hooded shell jacket with storm-sealed zips." },
        ],
      },
    },
    {
      slug: "harbor-parka",
      name: { en: "Harbor Parka", bn: "হারবার পার্কা" },
      title: { en: "Navy Longline Technical Parka", bn: "নেভি লংলাইন টেকনিক্যাল পার্কা" },
      description: {
        en: "Longline navy storm parka with concealed snap placket, sculpted hood, and matte water-repellent finish.",
        bn: "নেভি কালারের লংলাইন ওয়াটার-রিপেলেন্ট স্টর্ম পার্কা।",
      },
      categorySlug: "outerwear",
      product_type: "Outerwear",
      subcategory: "Technical Parka",
      price: 284,
      discount_price: 259,
      stock_quantity: 24,
      assetKey: "prod-harbor-parka",
      extraAssets: [],
      variants: apparelVariants,
      attributes: { Color: "Navy", Shell: "Matte Technical Twill", Length: "Mid-Thigh Parka" },
      detailed_info: {
        badge: "WINTER EDITION",
        fit_note: "Generous tailored silhouette for layering.",
        accordion: [
          { title: "Description", body: "Longline navy storm parka with concealed snap placket and sculpted hood." },
        ],
      },
    },
  ];

  const productIds = new Map<string, number>();
  for (const p of productSpecs) {
    const thumb = getMedia(p.assetKey);
    const gallery = [
      { id: thumb.id, url: thumb.url },
      ...p.extraAssets.map((k) => {
        const m = getMedia(k);
        return { id: m.id, url: m.url };
      }),
    ];
    const catId = categoryIds.get(p.categorySlug) ?? null;

    const existing = await ProductModel.findByIdOrSlug(p.slug);
    if (existing) {
      await ProductModel.update(existing.id, {
        name: p.name,
        title: p.title,
        description: p.description,
        detailedInfo: p.detailed_info,
        thumbnailUrl: thumb.url,
        thumbnailId: thumb.id,
        images: gallery,
        price: p.price,
        discountPrice: p.discount_price,
        stockQuantity: p.stock_quantity,
        categoryId: catId,
        productType: p.product_type,
        subcategory: p.subcategory,
        attributes: p.attributes as unknown as Record<string, string>,
        variants: p.variants,
        status: "enable",
      });
      productIds.set(p.slug, existing.id);
    } else {
      const created = await ProductModel.create({
        slug: p.slug,
        name: p.name,
        title: p.title,
        description: p.description,
        detailedInfo: p.detailed_info,
        thumbnailUrl: thumb.url,
        thumbnailId: thumb.id,
        images: gallery,
        price: p.price,
        discountPrice: p.discount_price,
        stockQuantity: p.stock_quantity,
        categoryId: catId,
        productType: p.product_type,
        subcategory: p.subcategory,
        attributes: p.attributes as unknown as Record<string, string>,
        variants: p.variants,
        status: "enable",
      });
      productIds.set(p.slug, created.id);
    }
  }

  console.log("5. Seeding 6 Curated Looks with interactive pins...");
  const lookSpecs = [
    {
      name: { en: "The City Edit", bn: "দ্য সিটি এডিট" },
      title: { en: "A charcoal knit and easy denim.", bn: "চারকোল নিট এবং সহজ ডেনিম।" },
      assetKey: "look-1",
      sort_order: 1,
      pieces: [
        { slug: "tatum-5-orbit-copy", left: 47, top: 27 },
        { slug: "tshirt", left: 48, top: 58 },
        { slug: "sweatshirt", left: 45, top: 90 },
      ],
    },
    {
      name: { en: "Gallery Opening — Clean Tee", bn: "গ্যালারি ওপেনিং — ক্লিন টি" },
      title: { en: "A clean white tee and relaxed denim.", bn: "সাদা টি-শার্ট এবং রিল্যাক্সড ডেনিম।" },
      assetKey: "look-5",
      sort_order: 2,
      pieces: [
        { slug: "tatum-5-orbit", left: 50, top: 28 },
        { slug: "hoodie-black", left: 48, top: 58 },
        { slug: "tshirt", left: 45, top: 88 },
      ],
    },
    {
      name: { en: "Gallery Opening — Olive Knit", bn: "গ্যালারি ওপেনিং — অলিভ নিট" },
      title: { en: "Olive knitwear. A grounded palette.", bn: "অলিভ নিটওয়্যার ও গ্রাউন্ডেড প্যালেট।" },
      assetKey: "look-4",
      sort_order: 3,
      pieces: [
        { slug: "sweatshirt-plus", left: 50, top: 28 },
        { slug: "tatum-5-orbit", left: 48, top: 58 },
        { slug: "tshirt", left: 45, top: 88 },
      ],
    },
    {
      name: { en: "Studio Day — Monochrome", bn: "স্টুডিও ডে — মনোক্রোম" },
      title: { en: "Black, white and laid-back denim.", bn: "ব্ল্যাক, হোয়াইট এবং লেড-ব্যাক ডেনিম।" },
      assetKey: "look-6",
      sort_order: 4,
      pieces: [
        { slug: "hoodie-black", left: 50, top: 28 },
        { slug: "tatum-5-orbit-copy", left: 48, top: 58 },
        { slug: "tshirt", left: 45, top: 88 },
      ],
    },
    {
      name: { en: "Studio Day — Burgundy Layers", bn: "স্টুডিও ডে — বার্গান্ডি লেয়ার্স" },
      title: { en: "Burgundy layers. A tailored perspective.", bn: "বার্গান্ডি লেয়ার্স ও টেইলর্ড লুক।" },
      assetKey: "look-3",
      sort_order: 5,
      pieces: [
        { slug: "sweatshirt", left: 50, top: 28 },
        { slug: "tatum-5-orbit", left: 48, top: 58 },
        { slug: "tshirt", left: 45, top: 88 },
      ],
    },
    {
      name: { en: "Studio Day — Grey Crew", bn: "স্টুডিও ডে — গ্রে ক্রু" },
      title: { en: "A grey crew and your favourite denim.", bn: "গ্রে ক্রু এবং পছন্দের ডেনিম।" },
      assetKey: "look-2",
      sort_order: 6,
      pieces: [
        { slug: "hoodie", left: 50, top: 28 },
        { slug: "air-jordan-12-retro-copy", left: 48, top: 58 },
        { slug: "tshirt", left: 45, top: 88 },
      ],
    },
  ];

  const existingLooks = await LookModel.list();
  for (const l of lookSpecs) {
    const img = getMedia(l.assetKey);
    const products = l.pieces.map((pc, idx) => ({
      product_id: productIds.get(pc.slug)!,
      pin_left: pc.left,
      pin_top: pc.top,
      sort_order: idx,
    }));

    const match = existingLooks.find((el) => el.name?.en === l.name.en);
    if (match) {
      await LookModel.update(match.id, {
        name: l.name,
        title: l.title,
        imageUrl: img.url,
        imageId: img.id,
        status: "enable",
        sortOrder: l.sort_order,
        products,
      });
    } else {
      await LookModel.create({
        name: l.name,
        title: l.title,
        imageUrl: img.url,
        imageId: img.id,
        status: "enable",
        sortOrder: l.sort_order,
        products,
      });
    }
  }

  // Final verification summary
  const cats = await CategoryModel.list({ onlyEnabled: true });
  const prods = await ProductModel.list({ onlyEnabled: true, page: 1, limit: 50 });
  const looks = await LookModel.list({ onlyEnabled: true });

  console.log("\n=== SEED COMPLETE ===");
  console.log(`Media uploaded to Cloudinary: ${uploadedMap.size}`);
  console.log(`Enabled Categories (${cats.length}):`);
  for (const c of cats) {
    console.log(`  - ${c.name.en} (${c.slug}): ${c.product_count} products`);
  }
  console.log(`Enabled Products: ${prods.total}`);
  console.log(`Enabled Looks: ${looks.length} (total linked pieces: ${looks.reduce((s, x) => s + x.products.length, 0)})`);
  process.exit(0);
}

main().catch((err) => {
  console.error("Seed failed:", err);
  process.exit(1);
});
