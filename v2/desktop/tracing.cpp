#include "tracing.h"

#ifdef WATCHPAIR_OTEL
#include "http_fetch.h"
#include <QCoreApplication>
#include <QJsonArray>
#include <QJsonDocument>
#include <opentelemetry/sdk/trace/batch_span_processor_factory.h>
#include <opentelemetry/sdk/trace/span_data.h>
#include <opentelemetry/sdk/trace/tracer_provider_factory.h>
#include <opentelemetry/trace/propagation/http_trace_context.h>
#include <array>
#include <atomic>

namespace wp {
namespace {
namespace otel = opentelemetry;
namespace sdk = otel::sdk::trace;

template <std::size_t Size, class Id> QString hex(Id id) {
  std::array<char, Size> text{};
  id.ToLowerBase16(text);
  return QString::fromLatin1(text.data(), text.size());
}

QJsonArray attributes(const sdk::SpanData &span) {
  QJsonArray rows;
  for (const auto &[key, value] : span.GetAttributes()) {
    QJsonObject encoded;
    if (const auto *flag = otel::nostd::get_if<bool>(&value))
      encoded.insert(QStringLiteral("boolValue"), *flag);
    if (const auto *integer = otel::nostd::get_if<int64_t>(&value))
      encoded.insert(QStringLiteral("intValue"), QString::number(qlonglong(*integer)));
    if (const auto *text = otel::nostd::get_if<std::string>(&value))
      encoded.insert(QStringLiteral("stringValue"), QString::fromStdString(*text));
    if (!encoded.isEmpty())
      rows.append(QJsonObject{{QStringLiteral("key"), QString::fromStdString(key)}, {QStringLiteral("value"), encoded}});
  }
  return rows;
}

QJsonObject encodeSpan(const sdk::SpanData &span) {
  const auto started = span.GetStartTime().time_since_epoch();
  const auto name = span.GetName();
  QJsonObject row{{QStringLiteral("name"), QString::fromUtf8(name.data(), name.size())},
                  {QStringLiteral("traceId"), hex<32>(span.GetTraceId())},
                  {QStringLiteral("spanId"), hex<16>(span.GetSpanId())},
                  {QStringLiteral("flags"), int(span.GetSpanContext().trace_flags().flags())},
                  {QStringLiteral("kind"), span.GetSpanKind() == otel::trace::SpanKind::kClient ? 3 : 1},
                  {QStringLiteral("startTimeUnixNano"), QString::number(qlonglong(started.count()))},
                  {QStringLiteral("endTimeUnixNano"), QString::number(qlonglong((started + span.GetDuration()).count()))},
                  {QStringLiteral("attributes"), attributes(span)}};
  if (span.GetParentSpanId().IsValid())
    row.insert(QStringLiteral("parentSpanId"), hex<16>(span.GetParentSpanId()));
  if (span.GetStatus() == otel::trace::StatusCode::kError)
    row.insert(QStringLiteral("status"), QJsonObject{{QStringLiteral("code"), 2}});
  QJsonArray links;
  for (const auto &link : span.GetLinks())
    links.append(QJsonObject{{QStringLiteral("traceId"), hex<32>(link.GetSpanContext().trace_id())},
                             {QStringLiteral("spanId"), hex<16>(link.GetSpanContext().span_id())}});
  if (!links.isEmpty())
    row.insert(QStringLiteral("links"), links);
  return row;
}

// The SDK creates and batches spans. The pilot uses OTLP/HTTP JSON with the
// existing TLS-verified HTTP worker, so desktop builds need no protobuf runtime.
class OtlpExporter final : public sdk::SpanExporter {
public:
  explicit OtlpExporter(QUrl endpoint) : endpoint_(std::move(endpoint)) {
    const auto tag = [](const QString &key, const QString &value) {
      return QJsonObject{{QStringLiteral("key"), key},
                         {QStringLiteral("value"), QJsonObject{{QStringLiteral("stringValue"), value}}}};
    };
    resource_.insert(QStringLiteral("attributes"), QJsonArray{
        tag(QStringLiteral("service.name"), QStringLiteral("watchpair-desktop")),
        tag(QStringLiteral("service.version"), QCoreApplication::applicationVersion()),
#ifdef Q_OS_WIN
        tag(QStringLiteral("os.type"), QStringLiteral("windows"))});
#else
        tag(QStringLiteral("os.type"), QStringLiteral("linux"))});
#endif
  }
  std::unique_ptr<sdk::Recordable> MakeRecordable() noexcept override { return std::make_unique<sdk::SpanData>(); }
  otel::sdk::common::ExportResult Export(const otel::nostd::span<std::unique_ptr<sdk::Recordable>> &records) noexcept override {
    using Result = otel::sdk::common::ExportResult;
    try {
      QJsonArray spans;
      for (const auto &record : records)
        spans.append(encodeSpan(static_cast<const sdk::SpanData &>(*record)));
      const QJsonObject scope{{QStringLiteral("scope"), QJsonObject{{QStringLiteral("name"), QStringLiteral("watchpair.series")}}},
                              {QStringLiteral("spans"), spans}};
      const QJsonObject batch{{QStringLiteral("resource"), resource_}, {QStringLiteral("scopeSpans"), QJsonArray{scope}}};
      HttpOptions options;
      options.url = endpoint_;
      options.method = QStringLiteral("POST");
      options.headers.insert("Content-Type", "application/json");
      options.body = QJsonDocument(QJsonObject{{QStringLiteral("resourceSpans"), QJsonArray{batch}}})
                         .toJson(QJsonDocument::Compact);
      options.control = std::make_shared<HttpControl>();
      options.timeoutSeconds = 2;
      options.maximumBytes = 64 * 1024;
      options.followRedirects = false;
      const auto response = fetchHttp(options);
      if (response.status != 200 || !response.error.isEmpty())
        return Result::kFailure;
      const auto partial = QJsonDocument::fromJson(response.body).object().value(QStringLiteral("partialSuccess")).toObject();
      return partial.value(QStringLiteral("rejectedSpans")).toVariant().toLongLong() == 0 ? Result::kSuccess : Result::kFailure;
    } catch (...) {
      return Result::kFailure;
    }
  }
  bool ForceFlush(std::chrono::microseconds) noexcept override { return true; }
  bool Shutdown(std::chrono::microseconds) noexcept override { return true; }

private:
  QUrl endpoint_;
  QJsonObject resource_;
};

std::unique_ptr<sdk::TracerProvider> &provider() {
  static auto instance = []() -> std::unique_ptr<sdk::TracerProvider> {
    const QUrl endpoint(qEnvironmentVariable("WATCHPAIR_OTEL_ENDPOINT"), QUrl::StrictMode);
    const auto host = endpoint.host();
    const bool loopback = host == QStringLiteral("127.0.0.1") || host == QStringLiteral("::1") || host == QStringLiteral("localhost");
    if (!endpoint.isValid() || host.isEmpty() || !endpoint.userInfo().isEmpty() || endpoint.hasQuery() ||
        endpoint.hasFragment() || (endpoint.scheme() != QStringLiteral("https") &&
                                    !(endpoint.scheme() == QStringLiteral("http") && loopback)))
      return {};
    sdk::BatchSpanProcessorOptions options;
    options.max_queue_size = 128;
    options.max_export_batch_size = 32;
    options.schedule_delay_millis = std::chrono::milliseconds(300);
    return sdk::TracerProviderFactory::Create(sdk::BatchSpanProcessorFactory::Create(
        std::make_unique<OtlpExporter>(endpoint), options));
  }();
  return instance;
}

struct TraceParent final : otel::context::propagation::TextMapCarrier {
  QByteArray value;
  otel::nostd::string_view Get(otel::nostd::string_view key) const noexcept override {
    return key == "traceparent" ? otel::nostd::string_view(value.constData(), value.size()) : otel::nostd::string_view();
  }
  void Set(otel::nostd::string_view key, otel::nostd::string_view text) noexcept override {
    if (key == "traceparent")
      value = QByteArray(text.data(), text.size());
  }
};

otel::context::Context extract(const QByteArray &header) {
  TraceParent carrier;
  carrier.value = header.size() <= 128 ? header : QByteArray();
  otel::context::Context root;
  return otel::trace::propagation::HttpTraceContext{}.Extract(carrier, root);
}
} // namespace

struct TraceSpan::Data {
  otel::nostd::shared_ptr<otel::trace::Span> span;
  std::atomic_bool ended{false};
  ~Data() {
    if (span && !ended.exchange(true))
      span->End();
  }
};

TraceSpan TraceSpan::start(const char *name, bool client, const QByteArray &parent, const QByteArray &link) {
  TraceSpan result;
  if (!provider())
    return result;
  auto tracer = provider()->GetTracer("watchpair.series");
  otel::trace::StartSpanOptions options;
  options.kind = client ? otel::trace::SpanKind::kClient : otel::trace::SpanKind::kInternal;
  options.parent = extract(parent);
  const auto related = otel::trace::GetSpan(extract(link))->GetContext();
  result.data_ = std::make_shared<Data>();
  result.data_->span = related.IsValid() ? tracer->StartSpan(name, {}, {{related, {}}}, options)
                                        : tracer->StartSpan(name, options);
  return result;
}

QByteArray TraceSpan::traceparent() const {
  if (!data_)
    return {};
  TraceParent carrier;
  otel::context::Context root;
  otel::trace::propagation::HttpTraceContext{}.Inject(carrier, otel::trace::SetSpan(root, data_->span));
  return carrier.value;
}

QJsonObject TraceSpan::diagnosticFields() const {
  if (!data_)
    return {};
  const auto span = data_->span->GetContext();
  return {{QStringLiteral("traceId"), hex<32>(span.trace_id())}, {QStringLiteral("spanId"), hex<16>(span.span_id())}};
}

void TraceSpan::attribute(const char *key, QJsonValue value) const {
  if (!data_ || data_->ended)
    return;
  if (value.isBool())
    data_->span->SetAttribute(key, value.toBool());
  else if (value.isDouble())
    data_->span->SetAttribute(key, int64_t(value.toInteger()));
  else if (value.isString()) {
    const auto text = value.toString().left(128).toUtf8();
    data_->span->SetAttribute(key, otel::nostd::string_view(text.constData(), text.size()));
  }
}

void TraceSpan::error(const char *type) const {
  if (data_ && !data_->ended) {
    data_->span->SetAttribute("error.type", otel::nostd::string_view(type));
    data_->span->SetStatus(otel::trace::StatusCode::kError);
  }
}
void TraceSpan::end() const { if (data_ && !data_->ended.exchange(true)) data_->span->End(); }
bool tracingEnabled() { return bool(provider()); }
void shutdownTracing() { if (provider()) provider()->Shutdown(std::chrono::seconds(2)); }
} // namespace wp
#else
namespace wp {
TraceSpan TraceSpan::start(const char *, bool, const QByteArray &, const QByteArray &) { return {}; }
QByteArray TraceSpan::traceparent() const { return {}; }
QJsonObject TraceSpan::diagnosticFields() const { return {}; }
void TraceSpan::attribute(const char *, QJsonValue) const {}
void TraceSpan::error(const char *) const {}
void TraceSpan::end() const {}
bool tracingEnabled() { return false; }
void shutdownTracing() {}
} // namespace wp
#endif
