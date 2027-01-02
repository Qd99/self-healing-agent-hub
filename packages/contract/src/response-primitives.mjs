const record = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const text = (v) => typeof v === "string";
const nonempty = (v) => text(v) && v.length > 0;
const integer = (v) => Number.isSafeInteger(v) && v >= 0;
const positiveInteger = (value) => integer(value) && value > 0;
const boundedText = (value, limit) => text(value) && value.length <= limit;
const one = (v, values) => values.includes(v);
const check = (condition) => {
  if (!condition)
    throw Object.assign(new Error("管理服务返回的数据格式不正确。"), {
      code: "INVALID_RESPONSE",
    });
};
const date = (v) => text(v) && Number.isFinite(Date.parse(v));

export { record, text, nonempty, integer, positiveInteger, boundedText, one, check, date };
