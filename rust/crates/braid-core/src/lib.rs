//! Pure Rust foundations for the versioned Braid core contract.

#![deny(unsafe_code)]

use serde::{Deserialize, Deserializer, Serialize, Serializer};
use serde_json::{Map, Value};

pub mod board;
pub mod dispatch;
pub mod events;
pub mod flow;
pub mod lifecycle;
pub mod lock;
pub mod observation;
pub mod process;
pub mod reader;
pub mod retention;
pub mod store;
pub mod worker;

/// The cross-language contract version, independent of the package version.
pub const CORE_CONTRACT_VERSION: u32 = 1;
/// The largest integer that can cross a JavaScript JSON boundary without rounding.
pub const MAX_JS_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

/// The minimum handshake advertised by P2-01. Later phases add operations explicitly.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Handshake {
    /// Contract version.
    pub version: u32,
    /// Operations implemented by this backend.
    pub operations: Vec<String>,
}

impl Default for Handshake {
    fn default() -> Self {
        Self {
            version: CORE_CONTRACT_VERSION,
            operations: Vec::new(),
        }
    }
}

impl Handshake {
    /// Return the P2-01 handshake with no timeline operation enabled yet.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }
}

/// The seven stable error categories in the P1-03 contract.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ErrorCategory {
    /// The request shape or value is invalid.
    InvalidInput,
    /// The caller is outside the trusted scope.
    Unauthorized,
    /// The requested object is absent.
    NotFound,
    /// Persisted state cannot be trusted.
    CorruptState,
    /// The evidence was superseded before use.
    StaleEvidence,
    /// The negotiated backend cannot provide the operation.
    CapabilityUnavailable,
    /// Execution failed after validation.
    ExecutionFailed,
}

/// Whether a requested effect was applied.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EffectState {
    /// No side effect was applied.
    NotApplied,
    /// The side effect was applied.
    Applied,
    /// The effect must be checked against authoritative state.
    Unknown,
}

/// A category and effect are intentionally independent dimensions.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CoreError {
    /// Error category.
    pub category: ErrorCategory,
    /// Effect state.
    pub effect: EffectState,
}

/// A versioned failed response carrying a [`CoreError`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CoreFailure {
    /// Contract version.
    pub version: u32,
    /// Always false for a failure response.
    pub ok: bool,
    /// Structured error.
    pub error: CoreError,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct CoreFailureWire {
    version: u32,
    ok: bool,
    error: CoreError,
}

impl Serialize for CoreFailure {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        CoreFailureWire {
            version: CORE_CONTRACT_VERSION,
            ok: false,
            error: self.error,
        }
        .serialize(serializer)
    }
}

impl<'de> Deserialize<'de> for CoreFailure {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        let wire = CoreFailureWire::deserialize(deserializer)?;
        if wire.version != CORE_CONTRACT_VERSION || wire.ok {
            return Err(serde::de::Error::custom("invalid core failure envelope"));
        }
        Ok(Self::new(wire.error))
    }
}

impl CoreFailure {
    /// Construct the canonical versioned failure response.
    #[must_use]
    pub const fn new(error: CoreError) -> Self {
        Self {
            version: CORE_CONTRACT_VERSION,
            ok: false,
            error,
        }
    }
}

/// Encode the canonical failed response as compact JSON.
pub fn core_failure_json(error: CoreError) -> Result<String, serde_json::Error> {
    serde_json::to_string(&CoreFailure::new(error))
}

/// The primitive values accepted by `encodeValue` in `src/core-contract.mjs`.
#[derive(Debug, Clone, PartialEq)]
pub enum EncodedPrimitive {
    /// A JSON boolean.
    Bool(bool),
    /// A safe JavaScript integer.
    Integer(i64),
    /// A finite JavaScript number which is not represented as an integer here.
    Float(f64),
    /// A UTF-8 string.
    String(String),
}

/// A value preserving absent, explicit null, and a primitive value.
#[derive(Debug, Clone, PartialEq)]
pub enum EncodedValue {
    /// The property was not present.
    Absent,
    /// The property was explicitly null.
    Null,
    /// The property contained an accepted primitive.
    Value(EncodedPrimitive),
}

impl EncodedPrimitive {
    fn to_json(&self) -> Result<Value, &'static str> {
        match self {
            Self::Bool(value) => Ok(Value::Bool(*value)),
            Self::Integer(value) => {
                if value.unsigned_abs() > MAX_JS_SAFE_INTEGER {
                    return Err("integer exceeds MAX_JS_SAFE_INTEGER");
                }
                Ok(Value::Number((*value).into()))
            }
            Self::Float(value) if value.is_finite() => {
                if value.fract() == 0.0 && value.abs() > MAX_JS_SAFE_INTEGER as f64 {
                    return Err("integer exceeds MAX_JS_SAFE_INTEGER");
                }
                serde_json::Number::from_f64(*value)
                    .map(Value::Number)
                    .ok_or("non-finite float")
            }
            Self::Float(_) => Err("non-finite float"),
            Self::String(value) => Ok(Value::String(value.clone())),
        }
    }

    fn from_json(value: &Value) -> Result<Self, &'static str> {
        match value {
            Value::Bool(value) => Ok(Self::Bool(*value)),
            Value::String(value) => Ok(Self::String(value.clone())),
            Value::Number(number) if number.is_i64() => {
                let value = number.as_i64().ok_or("invalid integer")?;
                if value.unsigned_abs() > MAX_JS_SAFE_INTEGER {
                    return Err("integer exceeds MAX_JS_SAFE_INTEGER");
                }
                Ok(Self::Integer(value))
            }
            Value::Number(number) if number.is_u64() => {
                let value = number.as_u64().ok_or("invalid integer")?;
                if value > MAX_JS_SAFE_INTEGER {
                    return Err("integer exceeds MAX_JS_SAFE_INTEGER");
                }
                Ok(Self::Integer(
                    i64::try_from(value).map_err(|_| "invalid integer")?,
                ))
            }
            Value::Number(number) => {
                let value = number.as_f64().ok_or("invalid number")?;
                if !value.is_finite() {
                    return Err("non-finite float");
                }
                if value.fract() == 0.0 && value.abs() > MAX_JS_SAFE_INTEGER as f64 {
                    return Err("integer exceeds MAX_JS_SAFE_INTEGER");
                }
                Ok(Self::Float(value))
            }
            _ => Err("value must be a primitive"),
        }
    }
}

impl Serialize for EncodedValue {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        let mut object = Map::new();
        match self {
            Self::Absent => {
                object.insert("kind".to_owned(), Value::String("absent".to_owned()));
            }
            Self::Null => {
                object.insert("kind".to_owned(), Value::String("null".to_owned()));
            }
            Self::Value(value) => {
                object.insert("kind".to_owned(), Value::String("value".to_owned()));
                object.insert(
                    "value".to_owned(),
                    value.to_json().map_err(serde::ser::Error::custom)?,
                );
            }
        }
        Value::Object(object).serialize(serializer)
    }
}

impl<'de> Deserialize<'de> for EncodedValue {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        let object = Map::<String, Value>::deserialize(deserializer)?;
        let kind = object
            .get("kind")
            .and_then(Value::as_str)
            .ok_or_else(|| serde::de::Error::custom("encoded value requires a string kind"))?;
        match kind {
            "absent" if object.len() == 1 => Ok(Self::Absent),
            "null" if object.len() == 1 => Ok(Self::Null),
            "value" if object.len() == 2 => {
                let value = object
                    .get("value")
                    .ok_or_else(|| serde::de::Error::custom("value is required"))?;
                EncodedPrimitive::from_json(value)
                    .map(Self::Value)
                    .map_err(serde::de::Error::custom)
            }
            _ => Err(serde::de::Error::custom("invalid encoded value shape")),
        }
    }
}

/// An explicit finite millisecond duration or an unbounded duration.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DurationSpec {
    /// A finite unsigned millisecond count.
    Milliseconds { ms: u64 },
    /// An explicit infinite duration.
    Infinite,
}

impl Serialize for DurationSpec {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        let mut object = Map::new();
        match self {
            Self::Milliseconds { ms } => {
                if *ms > MAX_JS_SAFE_INTEGER {
                    return Err(serde::ser::Error::custom(
                        "duration exceeds MAX_JS_SAFE_INTEGER",
                    ));
                }
                object.insert("kind".to_owned(), Value::String("ms".to_owned()));
                object.insert("ms".to_owned(), Value::Number((*ms).into()));
            }
            Self::Infinite => {
                object.insert("kind".to_owned(), Value::String("infinite".to_owned()));
            }
        }
        Value::Object(object).serialize(serializer)
    }
}

impl<'de> Deserialize<'de> for DurationSpec {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        let object = Map::<String, Value>::deserialize(deserializer)?;
        match (
            object.get("kind").and_then(Value::as_str),
            object.get("ms"),
            object.len(),
        ) {
            (Some("ms"), Some(Value::Number(ms)), 2) if ms.is_u64() => {
                let ms = ms
                    .as_u64()
                    .ok_or_else(|| serde::de::Error::custom("invalid millisecond duration"))?;
                if ms > MAX_JS_SAFE_INTEGER {
                    return Err(serde::de::Error::custom(
                        "duration exceeds MAX_JS_SAFE_INTEGER",
                    ));
                }
                Ok(Self::Milliseconds { ms })
            }
            (Some("infinite"), None, 1) => Ok(Self::Infinite),
            _ => Err(serde::de::Error::custom("invalid duration shape")),
        }
    }
}

/// Validate an epoch millisecond timestamp without JavaScript rounding.
pub fn validate_timestamp(value: i128) -> Result<u64, CoreError> {
    validate_safe_integer(value, 0)
}

/// Validate a byte offset without JavaScript rounding.
pub fn validate_byte_offset(value: i128) -> Result<u64, CoreError> {
    validate_safe_integer(value, 0)
}

/// Validate a positive process identifier without JavaScript rounding.
pub fn validate_pid(value: i128) -> Result<u64, CoreError> {
    validate_safe_integer(value, 1)
}

/// Validate a parent process identifier, where zero means no parent.
pub fn validate_parent_pid(value: i128) -> Result<u64, CoreError> {
    validate_safe_integer(value, 0)
}

fn validate_safe_integer(value: i128, minimum: i128) -> Result<u64, CoreError> {
    if value < minimum || value > i128::from(MAX_JS_SAFE_INTEGER) {
        return Err(CoreError {
            category: ErrorCategory::InvalidInput,
            effect: EffectState::NotApplied,
        });
    }
    u64::try_from(value).map_err(|_| CoreError {
        category: ErrorCategory::InvalidInput,
        effect: EffectState::NotApplied,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn invalid() -> CoreError {
        CoreError {
            category: ErrorCategory::InvalidInput,
            effect: EffectState::NotApplied,
        }
    }

    #[test]
    fn handshake_is_version_one_with_no_p2_operations() {
        let handshake = Handshake::new();
        assert_eq!(handshake.version, 1);
        assert!(handshake.operations.is_empty());
        assert_eq!(
            serde_json::to_string(&handshake).unwrap(),
            r#"{"version":1,"operations":[]}"#
        );
    }

    #[test]
    fn all_error_categories_and_effects_use_wire_names() {
        let error = CoreError {
            category: ErrorCategory::CapabilityUnavailable,
            effect: EffectState::NotApplied,
        };
        let encoded = core_failure_json(error).unwrap();
        assert_eq!(
            encoded,
            concat!(
                "{\"version\":1,\"ok\":false,\"error\":{",
                "\"category\":\"capability_unavailable\",",
                "\"effect\":\"not_applied\"}}"
            )
        );
        assert_eq!(
            serde_json::from_str::<Value>(&encoded).unwrap(),
            serde_json::json!({
                "version": 1,
                "ok": false,
                "error": {"category": "capability_unavailable", "effect": "not_applied"}
            })
        );
        for (category, wire) in [
            (ErrorCategory::InvalidInput, "invalid_input"),
            (ErrorCategory::Unauthorized, "unauthorized"),
            (ErrorCategory::NotFound, "not_found"),
            (ErrorCategory::CorruptState, "corrupt_state"),
            (ErrorCategory::StaleEvidence, "stale_evidence"),
            (
                ErrorCategory::CapabilityUnavailable,
                "capability_unavailable",
            ),
            (ErrorCategory::ExecutionFailed, "execution_failed"),
        ] {
            assert_eq!(serde_json::to_value(category).unwrap(), wire);
        }
        for (effect, wire) in [
            (EffectState::NotApplied, "not_applied"),
            (EffectState::Applied, "applied"),
            (EffectState::Unknown, "unknown"),
        ] {
            assert_eq!(serde_json::to_value(effect).unwrap(), wire);
        }
        for bad in [
            concat!(
                "{\"version\":2,\"ok\":false,\"error\":{\"category\":\"invalid_input\",",
                "\"effect\":\"not_applied\"}}"
            ),
            concat!(
                "{\"version\":1,\"ok\":true,\"error\":{\"category\":\"invalid_input\",",
                "\"effect\":\"not_applied\"}}"
            ),
        ] {
            assert!(serde_json::from_str::<CoreFailure>(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn encoded_values_match_js_wire_shapes_and_reject_extra_fields() {
        let values = [
            EncodedValue::Absent,
            EncodedValue::Null,
            EncodedValue::Value(EncodedPrimitive::Bool(false)),
            EncodedValue::Value(EncodedPrimitive::Integer(0)),
            EncodedValue::Value(EncodedPrimitive::Float(1.5)),
            EncodedValue::Value(EncodedPrimitive::String(String::new())),
            EncodedValue::Value(EncodedPrimitive::String("inherit".to_owned())),
        ];
        let wire = values
            .iter()
            .map(|value| serde_json::to_value(value).unwrap())
            .collect::<Vec<_>>();
        assert_eq!(
            Value::Array(wire),
            serde_json::json!([
                {"kind":"absent"},
                {"kind":"null"},
                {"kind":"value","value":false},
                {"kind":"value","value":0},
                {"kind":"value","value":1.5},
                {"kind":"value","value":""},
                {"kind":"value","value":"inherit"}
            ])
        );
        for value in values {
            let decoded: EncodedValue =
                serde_json::from_value(serde_json::to_value(&value).unwrap()).unwrap();
            assert_eq!(decoded, value);
        }
        for bad in [
            r#"{"kind":"absent","value":false}"#,
            r#"{"kind":"null","value":null}"#,
            r#"{"kind":"value"}"#,
            r#"{"kind":"value","value":null}"#,
            r#"{"kind":"value","value":9007199254740992}"#,
            r#"{"kind":"value","value":[]}"#,
        ] {
            assert!(serde_json::from_str::<EncodedValue>(bad).is_err(), "{bad}");
        }
        for number in [
            f64::NAN,
            f64::INFINITY,
            f64::NEG_INFINITY,
            (MAX_JS_SAFE_INTEGER + 1) as f64,
        ] {
            assert!(
                serde_json::to_value(EncodedValue::Value(EncodedPrimitive::Float(number))).is_err()
            );
        }
    }

    #[test]
    fn durations_are_strict_tagged_objects() {
        assert_eq!(
            serde_json::to_string(&DurationSpec::Milliseconds { ms: 0 }).unwrap(),
            r#"{"kind":"ms","ms":0}"#
        );
        assert_eq!(
            serde_json::to_string(&DurationSpec::Infinite).unwrap(),
            r#"{"kind":"infinite"}"#
        );
        assert!(
            serde_json::to_value(DurationSpec::Milliseconds {
                ms: MAX_JS_SAFE_INTEGER + 1,
            })
            .is_err()
        );
        for bad in [
            r#"{"kind":"ms"}"#,
            r#"{"kind":"ms","ms":-1}"#,
            r#"{"kind":"ms","ms":1.5}"#,
            r#"{"kind":"ms","ms":9007199254740992}"#,
            r#"{"kind":"ms","ms":0,"extra":true}"#,
            r#"{"kind":"infinite","ms":null}"#,
            r#"{"kind":"other"}"#,
        ] {
            assert!(serde_json::from_str::<DurationSpec>(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn safe_integer_validation_keeps_zero_and_rejects_signed_or_rounded_values() {
        assert_eq!(validate_timestamp(0), Ok(0));
        assert_eq!(
            validate_timestamp(i128::from(MAX_JS_SAFE_INTEGER)),
            Ok(MAX_JS_SAFE_INTEGER)
        );
        assert_eq!(
            validate_byte_offset(i128::from(MAX_JS_SAFE_INTEGER)),
            Ok(MAX_JS_SAFE_INTEGER)
        );
        assert_eq!(validate_pid(1), Ok(1));
        assert_eq!(
            validate_pid(i128::from(MAX_JS_SAFE_INTEGER)),
            Ok(MAX_JS_SAFE_INTEGER)
        );
        assert_eq!(validate_parent_pid(0), Ok(0));
        assert_eq!(
            validate_parent_pid(i128::from(MAX_JS_SAFE_INTEGER)),
            Ok(MAX_JS_SAFE_INTEGER)
        );
        for value in [-1, 0, 1, i128::from(MAX_JS_SAFE_INTEGER) + 1] {
            assert_eq!(
                validate_pid(value),
                if value == 1 { Ok(1) } else { Err(invalid()) }
            );
        }
        for check in [validate_timestamp, validate_byte_offset] {
            assert_eq!(check(-1), Err(invalid()));
            assert_eq!(check(i128::from(MAX_JS_SAFE_INTEGER) + 1), Err(invalid()));
        }
        assert_eq!(validate_parent_pid(-1), Err(invalid()));
    }
}
