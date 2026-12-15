import type {
  FailedRuleItem,
  InspectionChecks,
} from "../../models/image-compliance.model";
import type { ImageStandardRecord } from "../../models/image-standard.model";
import type { RawVisionAnalysis } from "./providers/types";

export interface ComplianceDecisionResult {
  status: "approved" | "rejected" | "manual_review";
  checks: InspectionChecks;
  failedRules: FailedRuleItem[];
  suggestions: string[];
  message: string;
}

function parseAspectRatio(ratio: string): number | null {
  if (!ratio || ratio.toLowerCase() === "any") return null;
  const parts = ratio.split(":").map((n) => Number(n.trim()));
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  return parts[0] / parts[1];
}

export const ComplianceDecisionService = {
  evaluate(input: {
    analysis: RawVisionAnalysis;
    standard: ImageStandardRecord;
    width?: number | null;
    height?: number | null;
  }): ComplianceDecisionResult {
    const { analysis, standard, width = null, height = null } = input;
    const mandatory = new Set(standard.mandatory_rules.map((r) => r.toLowerCase()));
    const failedRules: FailedRuleItem[] = [];
    const suggestions = new Set<string>(analysis.suggestions);

    // 1. Aspect ratio & resolution checks (deterministic when dimensions exist)
    let aspectRatioValid: boolean | null = null;
    const targetRatio = parseAspectRatio(standard.aspect_ratio);
    if (targetRatio !== null && width && height && height > 0) {
      const actualRatio = width / height;
      const diff = Math.abs(actualRatio - targetRatio) / targetRatio;
      aspectRatioValid = diff <= (standard.aspect_ratio_tolerance || 0.2);
      if (!aspectRatioValid) {
        failedRules.push({
          rule: "aspect_ratio",
          reason: `Image ratio (${width}x${height}) does not match required ${standard.aspect_ratio} aspect ratio.`,
          severity: mandatory.has("aspect_ratio") ? "high" : "medium",
        });
        suggestions.add(`Reframe or crop the image to a ${standard.aspect_ratio} aspect ratio.`);
      }
    }

    let resolutionValid: boolean | null = null;
    if (width && height) {
      resolutionValid = width >= standard.min_width && height >= standard.min_height;
      if (!resolutionValid) {
        failedRules.push({
          rule: "resolution",
          reason: `Image resolution (${width}x${height}) is below minimum ${standard.min_width}x${standard.min_height}.`,
          severity: mandatory.has("resolution") ? "high" : "medium",
        });
        suggestions.add(
          `Upload a higher resolution image (at least ${standard.min_width}x${standard.min_height}px).`,
        );
      }
    }

    // 2. Correct product type
    if (!analysis.isCorrectProduct) {
      failedRules.push({
        rule: "correct_product",
        reason: `Expected "${standard.product_type}", but detected "${analysis.detectedProductType}".`,
        severity: "high",
      });
      suggestions.add(`Upload an image clearly showing a ${standard.product_type}.`);
    }

    // 3. Exact product count
    const isSingleProduct = analysis.detectedProductCount === 1;
    if (analysis.detectedProductCount !== standard.required_product_count) {
      failedRules.push({
        rule: "product_count",
        reason: `Expected ${standard.required_product_count} product(s), but detected ${analysis.detectedProductCount}.`,
        severity: mandatory.has("product_count") || mandatory.has("single_product") ? "high" : "medium",
      });
      suggestions.add(
        `Use an image containing exactly ${standard.required_product_count} ${standard.product_type.toLowerCase()}(s).`,
      );
    }

    // 4. Full visibility
    if (standard.require_full_visibility && !analysis.productFullyVisible) {
      failedRules.push({
        rule: "full_visibility",
        reason: "The product is partially cropped or not fully visible in the frame.",
        severity: mandatory.has("full_visibility") ? "high" : "medium",
      });
      suggestions.add("Ensure the entire product is centered and fully visible without cropping.");
    }

    // 5. Viewing angle
    if (standard.allowed_angles.length > 0 && !analysis.angleAcceptable) {
      failedRules.push({
        rule: "viewing_angle",
        reason: `Detected angle "${analysis.detectedAngle}" is outside allowed angles (${standard.allowed_angles.join(", ")}).`,
        severity: mandatory.has("viewing_angle") ? "high" : "medium",
      });
      suggestions.add(`Capture the product from an allowed angle: ${standard.allowed_angles.join(", ")}.`);
    }

    // 6. Human model restriction
    if (!standard.allow_human_model && analysis.hasHumanModel) {
      failedRules.push({
        rule: "human_model",
        reason: "A human model is present, which is disallowed by this product standard.",
        severity: mandatory.has("human_model") ? "high" : "medium",
      });
      suggestions.add("Remove the human model and present the standalone product cleanly.");
    }

    // 7. Background requirement
    if (standard.background_requirement !== "any" && !analysis.backgroundSuitable) {
      failedRules.push({
        rule: "background",
        reason: `Background does not meet "${standard.background_requirement}" requirement${
          analysis.backgroundDescription ? ` (${analysis.backgroundDescription})` : ""
        }.`,
        severity: mandatory.has("background") ? "high" : "medium",
      });
      suggestions.add(
        `Place the product on a ${standard.background_requirement.replace("_", " ")} e-commerce studio background.`,
      );
    }

    // 8. Unrelated / forbidden objects
    if (analysis.hasUnrelatedObjects || analysis.unrelatedObjects.length > 0) {
      const objs = analysis.unrelatedObjects.join(", ");
      failedRules.push({
        rule: "no_unrelated_objects",
        reason: objs
          ? `Unrelated or forbidden objects detected: ${objs}.`
          : "Unrelated or forbidden objects detected in the image.",
        severity: mandatory.has("no_unrelated_objects") ? "high" : "medium",
      });
      suggestions.add("Remove unrelated props, hangers, watermarks, or extra items from the frame.");
    }

    // 9. Custom rules
    for (const violation of analysis.customRuleViolations) {
      if (violation.trim()) {
        failedRules.push({
          rule: "custom_rule",
          reason: violation.trim(),
          severity: "medium",
        });
      }
    }

    const checks: InspectionChecks = {
      isCorrectProduct: analysis.isCorrectProduct,
      isSingleProduct,
      detectedProductCount: analysis.detectedProductCount,
      productFullyVisible: analysis.productFullyVisible,
      angleAcceptable: analysis.angleAcceptable,
      detectedAngle: analysis.detectedAngle,
      hasHumanModel: analysis.hasHumanModel,
      backgroundSuitable: analysis.backgroundSuitable,
      hasUnrelatedObjects: analysis.hasUnrelatedObjects || analysis.unrelatedObjects.length > 0,
      unrelatedObjects: analysis.unrelatedObjects,
      aspectRatioValid,
      resolutionValid,
      width,
      height,
    };

    // Final decision — confidence alone NEVER approves; mandatory high-severity failures reject.
    const hasHighFailure = failedRules.some((r) => r.severity === "high");
    const isLowConfidence = analysis.confidence < (standard.min_confidence || 0.7);

    if (hasHighFailure) {
      return {
        status: "rejected",
        checks,
        failedRules,
        suggestions: Array.from(suggestions),
        message: `${failedRules.length} compliance issue(s) found against "${standard.name}".`,
      };
    }

    if (isLowConfidence || failedRules.length > 0) {
      return {
        status: "manual_review",
        checks,
        failedRules,
        suggestions: Array.from(suggestions),
        message: isLowConfidence
          ? `AI confidence (${Math.round(analysis.confidence * 100)}%) is below threshold — manual admin review required.`
          : `Minor standard warnings detected — manual admin review recommended.`,
      };
    }

    return {
      status: "approved",
      checks,
      failedRules: [],
      suggestions: [],
      message: analysis.summary || `Image passed all rules for "${standard.name}".`,
    };
  },
};
