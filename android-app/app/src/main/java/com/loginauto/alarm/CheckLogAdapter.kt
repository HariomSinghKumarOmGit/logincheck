package com.loginauto.alarm

import android.graphics.drawable.GradientDrawable
import android.view.LayoutInflater
import android.view.ViewGroup
import androidx.core.content.ContextCompat
import androidx.recyclerview.widget.RecyclerView
import com.loginauto.alarm.databinding.ItemCheckLogBinding

class CheckLogAdapter : RecyclerView.Adapter<CheckLogAdapter.LogViewHolder>() {

    private val items = mutableListOf<CheckLogItem>()

    fun submitList(next: List<CheckLogItem>) {
        items.clear()
        items.addAll(next)
        notifyDataSetChanged()
    }

    override fun onCreateViewHolder(parent: ViewGroup, viewType: Int): LogViewHolder {
        val binding = ItemCheckLogBinding.inflate(
            LayoutInflater.from(parent.context),
            parent,
            false
        )
        return LogViewHolder(binding)
    }

    override fun onBindViewHolder(holder: LogViewHolder, position: Int) {
        holder.bind(items[position])
    }

    override fun getItemCount(): Int = items.size

    class LogViewHolder(
        private val binding: ItemCheckLogBinding
    ) : RecyclerView.ViewHolder(binding.root) {

        fun bind(item: CheckLogItem) {
            val ctx = binding.root.context
            binding.tvLogPlayerId.text = item.playerId
            binding.tvLogTime.text = MonitorApiClient.formatIsoTime(item.timestamp)

            val sourceLabel = when {
                item.source.equals("github-actions", ignoreCase = true) -> "cloud"
                item.source.isNotBlank() -> item.source.lowercase()
                else -> "monitor"
            }
            binding.tvLogMeta.text = "Cycle #${item.cycle}  •  ${item.amount} NPR  •  $sourceLabel"
            binding.tvLogMessage.text = item.message.ifBlank { "No message returned." }

            val isAlert = item.outcome == "ALERT"
            binding.logRowRoot.setBackgroundResource(
                if (isAlert) R.drawable.bg_log_card_alert else R.drawable.bg_log_card
            )

            val (badgeText, bgColorRes, textColorRes) = when (item.outcome) {
                "ALERT" -> Triple("Alert", R.color.accent_emerald_solid, R.color.white)
                "IGNORED" -> Triple("Ignored", R.color.surface_muted, R.color.text_secondary)
                "AUTH_REQUIRED" -> Triple("Login required", R.color.accent_amber_dim, R.color.accent_amber_text)
                "ERROR" -> Triple("Error", R.color.accent_red_dim, R.color.accent_red)
                else -> Triple("Other", R.color.surface_muted, R.color.text_secondary)
            }

            binding.tvLogOutcomeBadge.text = badgeText
            binding.tvLogOutcomeBadge.setTextColor(ContextCompat.getColor(ctx, textColorRes))
            val pillBg = GradientDrawable().apply {
                shape = GradientDrawable.RECTANGLE
                cornerRadius = 999f * ctx.resources.displayMetrics.density
                setColor(ContextCompat.getColor(ctx, bgColorRes))
            }
            binding.tvLogOutcomeBadge.background = pillBg
        }
    }
}
